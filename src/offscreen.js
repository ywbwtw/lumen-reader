/* Lumen Reader — 音频引擎（offscreen document）
 * 负责：Edge 在线神经语音（免 Key）/ Azure 语音（自有 Key）合成 + 分段播放 + 预取缓存
 */

const EDGE_TOKEN = window.LumenGec.TOKEN;
const EDGE_GEC_VER = '2-143.0.3650.75';
const EDGE_WS = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const AUDIO_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const CACHE_MAX = 30;

const ctx = {
  segments: [],
  index: 0,
  params: null,
  audio: null,
  token: 0,
  playing: false,
  paused: false,
  failStreak: 0,
  cache: new Map()
};

let previewAudio = null;
let previewToken = 0;

// 播放期间给后台发心跳，防止 Service Worker 因空闲被回收（Chrome 109+ 屏幕外文档消息会重置其计时器）
let heartbeatTimer = null;

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    try {
      chrome.runtime.sendMessage({
        target: 'bg-event',
        type: 'HEARTBEAT',
        playing: ctx.playing,
        paused: ctx.paused,
        hasAudio: !!(ctx.audio && !ctx.audio.ended)
      }).catch(() => {});
    } catch (e) { /* ignore */ }
  }, 8000);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function stopPreview() {
  previewToken++;
  if (previewAudio) {
    const a = previewAudio;
    previewAudio = null;
    a.onended = null;
    a.onerror = null;
    try { a.pause(); } catch (e) { /* ignore */ }
    try { a.src = ''; } catch (e) { /* ignore */ }
  }
}

/* ---------------- 基础工具 ---------------- */

function post(type, payload) {
  try {
    chrome.runtime.sendMessage(Object.assign({ target: 'bg-event', type }, payload || {})).catch(() => {});
  } catch (e) { /* ignore */ }
}

function stamp() {
  const d = new Date();
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p2 = n => String(n).padStart(2, '0');
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${p2(d.getUTCDate())} ${d.getUTCFullYear()} ` +
    `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmtRate(r) {
  const pct = Math.round((Number(r) || 1) * 100) - 100;
  return (pct > 0 ? '+' : '') + pct + '%';
}

function fmtPitch(p) {
  const v = Math.round(Number(p) || 0);
  return (v > 0 ? '+' : '') + v + '%';
}

function fnv(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
  }
  return h.toString(16);
}

/* Sec-MS-GEC v2 令牌由 src/gec.js 提供（微软 2026-10 起停用 v1 算法） */

/* ---------------- SSML ---------------- */

function buildSsml(text, p) {
  const lang = p.locale || 'zh-CN';
  const body = `<prosody rate="${fmtRate(p.rate)}" pitch="${fmtPitch(p.pitch)}">${esc(text)}</prosody>`;
  const inner = p.style
    ? `<mstts:express-as style="${esc(p.style)}" styledegree="1.0">${body}</mstts:express-as>`
    : body;
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ` +
    `xmlns:mstts="http://www.w3.org/2001/mstts" xml:lang="${lang}">` +
    `<voice name="${esc(p.voice)}">${inner}</voice></speak>`;
}

/* ---------------- Edge 合成 ---------------- */

function edgeSynth(text, p) {
  return Promise.resolve().then(() => window.LumenGec.secMsGec()).then(gec => new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID().replace(/-/g, '');
    const url = `${EDGE_WS}?TrustedClientToken=${EDGE_TOKEN}&Sec-MS-GEC=${gec}` +
      `&Sec-MS-GEC-Version=${EDGE_GEC_VER}&ConnectionId=${requestId}`;

    let ws = null;
    let done = false;
    const chunks = [];

    const timer = setTimeout(() => fail(new Error('Edge 合成超时（12 秒）')), 12000);

    function cleanup() {
      clearTimeout(timer);
      try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    }

    function fail(err) {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    }

    function finish() {
      if (done) return;
      done = true;
      cleanup();
      if (!chunks.length) { reject(new Error('Edge 未返回音频数据')); return; }
      let total = 0;
      for (const c of chunks) total += c.length;
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.length; }
      resolve(new Blob([out], { type: 'audio/mpeg' }));
    }

    try {
      ws = new WebSocket(url);
    } catch (e) {
      fail(e);
      return;
    }

    ws.binaryType = 'arraybuffer';

    ws.onopen = () => {
      const cfg = `{"context":{"synthesis":{"audio":{"metadataoptions":` +
        `{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},` +
        `"outputFormat":"${AUDIO_FORMAT}"}}}}`;
      ws.send(`X-Timestamp:${stamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${cfg}`);
      ws.send(`X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${stamp()}\r\nPath:ssml\r\n\r\n` +
        buildSsml(text, p));
    };

    ws.onmessage = (ev) => {
      const data = ev.data;
      if (typeof data === 'string') {
        if (data.indexOf('Path:turn.end') !== -1) finish();
        return;
      }
      const buf = new Uint8Array(data);
      if (buf.length <= 2) return;
      const headerLen = (buf[0] << 8) | buf[1];
      const payload = buf.subarray(2 + headerLen);
      if (payload.length) chunks.push(payload);
    };

    ws.onerror = () => fail(new Error('Edge 连接失败（网络受限或接口已变更）'));

    ws.onclose = () => {
      if (done) return;
      if (chunks.length) finish();
      else fail(new Error('Edge 连接被关闭'));
    };
  }));
}

/* ---------------- Azure 合成 ---------------- */

async function azureSynth(text, p) {
  const region = String(p.region || '').trim().toLowerCase();
  if (!/^[a-z0-9]{3,}$/.test(region)) {
    throw new Error('区域代码不合法，应为 eastasia / chinaeast2 这类形式');
  }
  if (!p.key) throw new Error('缺少 Azure 订阅密钥');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  let res;
  try {
    res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': p.key,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': AUDIO_FORMAT
      },
      body: buildSsml(text, p),
      signal: ctrl.signal
    });
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === 'AbortError') throw new Error('Azure 请求超时（10 秒）');
    throw e;
  }
  clearTimeout(timer);

  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 160); } catch (e) { /* ignore */ }
    if (res.status === 401) throw new Error('Azure 401：密钥无效或区域不匹配');
    if (res.status === 429) throw new Error('Azure 429：本月免费额度已用完或请求过快');
    throw new Error(`Azure ${res.status}${detail ? ' · ' + detail : ''}`);
  }
  return await res.blob();
}

/* ---------------- 合成入口（串行 + 重试 + style 回退） ---------------- */

// Azure 免费层对并发敏感，所有合成串行执行，避免偶发 429
let synthChain = Promise.resolve();
const pendingSynth = new Map();

function serialize(task) {
  const run = synthChain.then(task, task);
  synthChain = run.then(() => {}, () => {});
  return run;
}

async function synthOnce(text, p) {
  return p.engine === 'azure' ? await azureSynth(text, p) : await edgeSynth(text, p);
}

async function synth(text, p) {
  try {
    return await synthOnce(text, p);
  } catch (err) {
    if (p.style) {
      try {
        return await synthOnce(text, Object.assign({}, p, { style: '' }));
      } catch (e2) {
        err = e2;
      }
    }
    const msg = String(err && err.message || err);
    if (/429|50\d|Failed to fetch|NetworkError|network|超时|timeout/i.test(msg)) {
      await new Promise(r => setTimeout(r, 900));
      return await synthOnce(text, Object.assign({}, p, { style: '' }));
    }
    throw err;
  }
}

/* ---------------- 缓存 ---------------- */

function cacheKey(text, p) {
  return [p.engine, p.voice, p.rate, p.pitch, p.style || '-', fnv(text)].join('|');
}

function pruneCache() {
  if (ctx.cache.size <= CACHE_MAX) return;
  const entries = [...ctx.cache.entries()].sort((a, b) => a[1].ts - b[1].ts);
  const playingUrl = ctx.audio ? ctx.audio.src : '';
  while (ctx.cache.size > CACHE_MAX && entries.length) {
    const [k, v] = entries.shift();
    if (v.url === playingUrl) continue;
    try { URL.revokeObjectURL(v.url); } catch (e) { /* ignore */ }
    ctx.cache.delete(k);
  }
}

async function audioUrlFor(text, params) {
  const key = cacheKey(text, params);
  const hit = ctx.cache.get(key);
  if (hit) { hit.ts = Date.now(); return hit.url; }
  if (pendingSynth.has(key)) return pendingSynth.get(key);

  const job = serialize(() => synth(text, params))
    .then(blob => {
      const url = URL.createObjectURL(blob);
      ctx.cache.set(key, { url, ts: Date.now() });
      pruneCache();
      return url;
    })
    .finally(() => { pendingSynth.delete(key); });

  pendingSynth.set(key, job);
  return job;
}

/* ---------------- 播放驱动 ---------------- */

function finishAll() {
  ctx.playing = false;
  ctx.paused = false;
  stopHeartbeat();
  post('ALL_END', {});
}

function prefetch(i, token) {
  if (token !== ctx.token) return;
  if (i >= ctx.segments.length) return;
  audioUrlFor(ctx.segments[i], ctx.params).catch(() => {});
}

async function playFrom(i, token) {
  if (token !== ctx.token) return;
  if (i >= ctx.segments.length) { finishAll(); return; }

  post('SEGMENT_START', { index: i, total: ctx.segments.length });

  let url;
  try {
    url = await audioUrlFor(ctx.segments[i], ctx.params);
    ctx.failStreak = 0;
  } catch (err) {
    if (token !== ctx.token) return;
    ctx.failStreak = (ctx.failStreak || 0) + 1;
    const message = String(err && err.message || err);
    // 偶发失败（限流/超时）跳过这一段继续读，连续失败才真正停下
    if (ctx.failStreak <= 2) {
      post('SEGMENT_SKIP', { index: i, message });
      setTimeout(() => { if (token === ctx.token) playFrom(i + 1, token); }, 400);
      return;
    }
    ctx.playing = false;
    const stillPlaying = !!(ctx.audio && !ctx.audio.ended && !ctx.audio.paused);
    post('ERROR', { message, stillPlaying });
    return;
  }
  if (token !== ctx.token) return;

  const audio = new Audio(url);
  audio.preload = 'auto';
  ctx.audio = audio;
  ctx.index = i;
  ctx.playing = true;
  ctx.paused = false;
  ctx.failStreak = 0;
  startHeartbeat();

  audio.onended = () => {
    if (token !== ctx.token) return;
    playFrom(i + 1, token);
  };

  audio.onerror = () => {
    if (token !== ctx.token) return;
    ctx.playing = false;
    post('ERROR', { message: '音频解码/播放失败', stillPlaying: false });
  };

  audio.play().catch(() => {
    // offscreen 文档一般允许自动播放；若被拦，先用静音启动再恢复音量
    audio.muted = true;
    audio.play().then(() => { audio.muted = false; }).catch(err => {
      if (token !== ctx.token) return;
      ctx.playing = false;
      post('ERROR', { message: '浏览器拦截了自动播放：' + (err.message || '') });
    });
  });

  prefetch(i + 1, token);
}

function stopAll() {
  ctx.token++;
  ctx.playing = false;
  ctx.paused = false;
  stopHeartbeat();
  if (ctx.audio) {
    const a = ctx.audio;
    ctx.audio = null;
    a.onended = null;
    a.onerror = null;
    try { a.pause(); } catch (e) { /* ignore */ }
    try { a.src = ''; } catch (e) { /* ignore */ }
  }
}

/* ---------------- 消息处理 ---------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;

  switch (msg.type) {
    case 'PING':
      sendResponse({ ok: true, alive: true });
      break;

    case 'STATUS':
      sendResponse({
        ok: true,
        alive: true,
        playing: ctx.playing,
        paused: ctx.paused,
        hasAudio: !!ctx.audio,
        hasSegments: ctx.segments.length > 0,
        index: ctx.index
      });
      break;

    case 'SELFTEST': {
      audioUrlFor('引擎自检', msg.params)
        .then(() => sendResponse({ ok: true, bytes: 1 }))
        .catch(err => sendResponse({ ok: false, error: String(err && err.message || err) }));
      return true;
    }

    case 'PLAY': {
      stopAll();
      ctx.segments = Array.isArray(msg.segments) ? msg.segments.filter(s => s && s.trim()) : [];
      ctx.params = msg.params;
      ctx.index = Math.min(Math.max(0, msg.startIndex || 0), Math.max(0, ctx.segments.length - 1));
      const token = ctx.token;
      playFrom(ctx.index, token);
      sendResponse({ ok: true });
      break;
    }

    case 'PARAMS': {
      ctx.params = msg.params;
      if (ctx.playing) {
        const i = ctx.index;
        stopAllSilent();
        const token = ctx.token;
        playFrom(i, token);
      }
      sendResponse({ ok: true });
      break;
    }

    case 'PAUSE': {
      if (ctx.audio) { try { ctx.audio.pause(); } catch (e) { /* ignore */ } }
      ctx.paused = true;
      sendResponse({ ok: true });
      break;
    }

    case 'RESUME': {
      if (ctx.audio) {
        ctx.audio.play()
          .then(() => { ctx.paused = false; })
          .catch(err => post('ERROR', { message: '继续播放失败：' + err.message }));
        ctx.paused = false;
        sendResponse({ ok: true, resumed: true });
      } else if (ctx.segments.length) {
        ctx.paused = false;
        playFrom(ctx.index, ctx.token);
        sendResponse({ ok: true, resumed: true });
      } else {
        // 引擎侧队列已丢（文档被回收 / 播放结束），交给 background 重新起播
        ctx.paused = false;
        sendResponse({ ok: true, resumed: false });
      }
      break;
    }

    case 'STOP': {
      stopAll();
      stopPreview();
      sendResponse({ ok: true });
      break;
    }

    case 'PREVIEW': {
      stopPreview();
      const myToken = previewToken;
      const voice = msg.voice || (msg.params && msg.params.voice) || '';
      audioUrlFor(msg.text, msg.params).then(url => {
        if (myToken !== previewToken) return;
        const a = new Audio(url);
        previewAudio = a;
        const done = () => {
          if (previewAudio === a) previewAudio = null;
          post('PREVIEW_END', { voice });
        };
        a.onended = done;
        a.onerror = done;
        a.play().catch(() => { a.muted = true; a.play().then(() => { a.muted = false; }).catch(done); });
      }).catch(err => {
        if (myToken !== previewToken) return;
        post('PREVIEW_END', { voice });
        post('ERROR', { message: '试听失败：' + String(err && err.message || err) });
      });
      sendResponse({ ok: true });
      break;
    }

    case 'STOP_PREVIEW': {
      stopPreview();
      sendResponse({ ok: true });
      break;
    }

    default:
      sendResponse({ ok: false, error: 'unknown' });
  }
  return true;
});

/* 与 stopAll 相同，但保留 token 递增语义后由调用方读取新 token */
function stopAllSilent() {
  if (ctx.audio) {
    const a = ctx.audio;
    ctx.audio = null;
    a.onended = null;
    a.onerror = null;
    try { a.pause(); } catch (e) { /* ignore */ }
    try { a.src = ''; } catch (e) { /* ignore */ }
  }
  ctx.token++;
}
