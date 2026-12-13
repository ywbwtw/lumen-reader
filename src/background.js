/* Lumen Reader — background service worker
 * 职责：状态机、内容提取调度、与 offscreen 音频引擎通信、向侧边栏广播状态
 */

const OFFSCREEN_PATH = 'src/offscreen.html';

const DEFAULT_SETTINGS = {
  engine: 'edge',                 // 'edge' | 'azure'
  azureKey: '',
  azureRegion: '',
  voice: { edge: 'zh-CN-XiaoxiaoNeural', azure: '' },
  rate: 1,                        // 0.5 ~ 2.0
  pitch: 0,                       // -50 ~ +50 (%)
  style: '',                      // '' = 默认
  locale: 'zh-CN',                // 默认语言（筛选）
  gender: 'all',                  // 'all' | 'Female' | 'Male'
  favorites: { edge: [], azure: [] },
  highlight: true,
  favFirst: true,
  forceFull: false,
  showFloat: true,
  siteMode: 'all',          // 'all' | 'whitelist'
  whitelist: [],            // 白名单域名（含子域）
  siteSelectors: {},        // { hostname: 'css selector' } 手动指定正文区域
  setupDone: false
};

let settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
let queue = [];                   // [{ text, el? }]
let state = {
  title: '',
  url: '',
  total: 0,
  chars: 0,
  index: 0,
  playing: false,
  paused: false,
  mode: '',
  error: '',
  tabId: null,
  loading: false,
  done: false
};

/* ---------------- 会话持久化（Service Worker 被回收后恢复队列与进度） ---------------- */

const SESSION_KEY = 'lumen-playback';
let persistTimer = null;
let sessionRestored = false;
let persistFrozen = false;

function persistNow() {
  const payload = {
    queue: queue.slice(0, 3000).map(b => b.text),
    index: state.index,
    total: state.total,
    chars: state.chars,
    title: state.title,
    url: state.url,
    mode: state.mode,
    tabId: state.tabId,
    ts: Date.now()
  };
  try {
    chrome.storage.session.set({ [SESSION_KEY]: payload }).catch(() => {});
  } catch (e) { /* ignore */ }
}

function persist() {
  if (persistFrozen) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistNow, 450);
}

function applySnapshot(s) {
  queue = s.queue.map(t => ({ text: t }));
  state.index = Math.min(Math.max(0, s.index || 0), Math.max(0, queue.length - 1));
  state.total = queue.length;
  state.chars = s.chars || 0;
  state.title = s.title || '';
  state.url = s.url || '';
  state.mode = s.mode || '';
  state.done = false;
  state.playing = false;
  state.paused = false;
}

async function restoreSession() {
  if (sessionRestored) return;
  sessionRestored = true;
  try {
    const d = await chrome.storage.session.get(SESSION_KEY);
    const s = d && d[SESSION_KEY];
    if (!s || !Array.isArray(s.queue) || !s.queue.length) return;
    if (!s.ts || Date.now() - s.ts > 8 * 3600 * 1000) return;
    applySnapshot(s);
    state.tabId = s.tabId || null;
  } catch (e) { /* ignore */ }
}

async function restoreForTab(tab) {
  try {
    const d = await chrome.storage.session.get(SESSION_KEY);
    const s = d && d[SESSION_KEY];
    if (!s || !Array.isArray(s.queue) || !s.queue.length) return false;
    if (!tab || !tab.url || !s.url || s.url !== tab.url) return false;
    applySnapshot(s);
    state.tabId = tab.id || s.tabId || null;
    return true;
  } catch (e) {
    return false;
  }
}

/* ---------------- utils ---------------- */

function mergeSettings(patch) {
  const out = JSON.parse(JSON.stringify(settings));
  for (const k of Object.keys(patch || {})) {
    if (k === 'voice' || k === 'favorites') {
      out[k] = Object.assign({}, out[k], patch[k] || {});
    } else {
      out[k] = patch[k];
    }
  }
  return out;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

function hostAllowed(url) {
  if (!url) return false;
  if (settings.siteMode !== 'whitelist') return true;
  const host = hostOf(url);
  if (!host) return false;
  return (settings.whitelist || []).some((d) => {
    const dom = String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!dom) return false;
    return host === dom || host.endsWith('.' + dom);
  });
}

let settingsLoaded = false;

async function loadSettings() {
  try {
    const data = await chrome.storage.local.get('settings');
    if (data && data.settings) settings = mergeSettings(data.settings);
  } catch (e) { /* ignore */ }
  settingsLoaded = true;
  return settings;
}

async function saveSettings() {
  try {
    await chrome.storage.local.set({ settings });
  } catch (e) { /* ignore */ }
}

function snapshot() {
  return {
    title: state.title,
    url: state.url,
    total: state.total,
    chars: state.chars,
    index: state.index,
    playing: state.playing,
    paused: state.paused,
    mode: state.mode,
    error: state.error,
    loading: state.loading,
    done: state.done,
    settings
  };
}

function playerPayload(tabUrl) {
  const allowed = hostAllowed(tabUrl);
  return {
    target: 'content',
    type: 'PLAYER',
    playing: !!(state.playing && !state.paused),
    showFloat: !!settings.showFloat && allowed,
    allowed
  };
}

async function pushPlayerTo(tabId) {
  if (!tabId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    chrome.tabs.sendMessage(tabId, playerPayload(tab && tab.url)).catch(() => {});
  } catch (e) { /* tab 已关闭 */ }
}

// 设置变化（悬浮开关、白名单、站点模式）时广播到所有标签页
async function pushPlayerToAll() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (!t || !t.id) continue;
      chrome.tabs.sendMessage(t.id, playerPayload(t.url)).catch(() => {});
    }
  } catch (e) { /* ignore */ }
}

let lastFloatPush = 0;

// 悬浮键与侧边栏状态必须双向一致：任何播放状态变化都广播到所有标签页
function pushPlayerThrottled() {
  const now = Date.now();
  if (now - lastFloatPush < 150) return;
  lastFloatPush = now;
  pushPlayerToAll();
}

function broadcast() {
  chrome.runtime.sendMessage({ target: 'ui', type: 'STATE', state: snapshot() }).catch(() => {});
  pushPlayerThrottled();
  persist();
}

function voiceLocale(voice) {
  const parts = String(voice || '').split('-');
  if (parts.length >= 2) return `${parts[0]}-${parts[1]}`;
  return 'zh-CN';
}

function remainingChars(fromIndex) {
  let n = 0;
  for (let i = fromIndex; i < queue.length; i++) n += (queue[i].text || '').length;
  return n;
}

/* ---------------- offscreen ---------------- */

let creatingOffscreen = null;
let segStarted = false;
let playGuardTimer = null;

async function pingEngine() {
  try {
    const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'PING' });
    return !!(r && r.alive);
  } catch (e) {
    return false;
  }
}

async function ensureEngine(force) {
  if (creatingOffscreen) { await creatingOffscreen; return; }

  if (!force) {
    let ctxs = [];
    try {
      if (chrome.runtime.getContexts) {
        ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      }
    } catch (e) { /* ignore */ }

    if (ctxs && ctxs.length) {
      if (await pingEngine()) return true;
      // 文档存在但脚本无响应（被回收/初始化失败），关掉重建
      try { await chrome.offscreen.closeDocument(); } catch (e) { /* ignore */ }
    }
  } else {
    try { await chrome.offscreen.closeDocument(); } catch (e) { /* ignore */ }
  }

  creatingOffscreen = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['AUDIO_PLAYBACK'],
        justification: '朗读网页文本需要合成并播放音频'
      });
    } catch (err) {
      const m = String(err && err.message || err);
      if (!/single offscreen|already exists/i.test(m)) console.warn('[lumen] offscreen:', m);
    }
  })();

  try { await creatingOffscreen; } finally { creatingOffscreen = null; }

  // 轮询等待文档内的脚本注册好消息监听
  for (let i = 0; i < 26; i++) {
    if (await pingEngine()) return true;
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error('音频引擎启动超时');
}

async function toOffscreen(msg) {
  await ensureEngine();
  return chrome.runtime.sendMessage(Object.assign({ target: 'offscreen' }, msg));
}

function armPlayGuard() {
  clearTimeout(playGuardTimer);
  playGuardTimer = setTimeout(async () => {
    if (!state.playing || segStarted) return;
    // 触发前先问一次引擎：它其实在播的话，说明只是消息没到，不能把界面判成“已停止”
    const st = await toOffscreen({ type: 'STATUS' }).catch(() => null);
    if (st && st.ok && (st.hasAudio || st.playing)) return;
    state.playing = false;
    state.paused = false;
    state.error = '音频引擎没有响应：后台引擎可能未就绪或被回收。可在设置里点「音频引擎自检」查看具体原因。';
    broadcast();
  }, 6000);
}

function clearPlayGuard() {
  clearTimeout(playGuardTimer);
  playGuardTimer = null;
}

/* ---------------- 内容提取 ---------------- */

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function extractFromActiveTab() {
  const tab = await getActiveTab();
  if (!tab || !tab.id) throw new Error('找不到活动标签页');
  const url = tab.url || '';
  if (/^(chrome|edge|about|devtools|chrome-extension|view-source):/.test(url)) {
    throw new Error('浏览器内置页面无法读取，请在普通网页中使用');
  }
  if (!hostAllowed(url)) {
    throw new Error('当前域名不在白名单内：' + hostOf(url) + '。可到设置 → 站点范围里添加。');
  }

  let res = null;
  const force = settings.forceFull ? 'full' : '';
  const host = hostOf(url);
  const selector = (settings.siteSelectors || {})[host] || '';
  const payload = { target: 'content', type: 'EXTRACT', force, selector };
  try {
    res = await chrome.tabs.sendMessage(tab.id, payload);
  } catch (e) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/content.js'] });
      res = await chrome.tabs.sendMessage(tab.id, payload);
    } catch (e2) {
      throw new Error('无法注入到该页面（可能是受保护页面或商店页）');
    }
  }

  if (!res || !res.ok || !res.blocks || !res.blocks.length) {
    throw new Error((res && res.error) || '这一页没提取到可朗读的文字');
  }

  if (res.selectorBroken) {
    state.error = '本页保存的正文区域已失效（页面结构可能变了），已回退自动识别。可重新框选，或点「恢复自动识别」清掉这条记录。';
  }

  state.tabId = tab.id;
  state.title = res.title || tab.title || '当前页面';
  state.url = url;
  state.mode = res.mode || '';
  state.chars = res.chars || 0;
  state.total = res.blocks.length;
  state.index = 0;
  state.done = false;
  state.error = '';
  queue = res.blocks.map(b => ({ text: b.text }));
  return snapshot();
}

function buildParams(voiceOverride, opts) {
  const engine = settings.engine === 'azure' ? 'azure' : 'edge';
  const voice = voiceOverride || (settings.voice && settings.voice[engine]) || '';
  if (!voice) throw new Error('请先在音色列表里选择一个音色');
  if (engine === 'azure') {
    if (!settings.azureKey) throw new Error('Azure 模式需要先填写订阅密钥');
    if (!settings.azureRegion) throw new Error('Azure 模式需要先填写区域代码（如 eastasia）');
  }
  return {
    engine,
    voice,
    locale: voiceLocale(voice),
    rate: (opts && opts.rate != null) ? opts.rate : (Number(settings.rate) || 1),
    pitch: (opts && opts.pitch != null) ? opts.pitch : (Number(settings.pitch) || 0),
    style: (opts && opts.style != null) ? opts.style : (settings.style || ''),
    key: settings.azureKey || '',
    region: settings.azureRegion || ''
  };
}

const PREVIEW_TEXT = {
  zh: '你好，我是这个音色，听起来还顺耳吗？',
  ja: 'こんにちは、この声はどうですか。',
  ko: '안녕하세요, 이 목소리는 어떠신가요?',
  ru: 'Привет, так звучит этот голос.',
  en: 'Hi, this is how I sound. Do you like it?'
};

function previewText(locale) {
  const p = String(locale || '').slice(0, 2).toLowerCase();
  return PREVIEW_TEXT[p] || PREVIEW_TEXT.en;
}

/* ---------------- 播放控制 ---------------- */

async function cmdPrepare() {
  state.loading = true;
  state.error = '';
  broadcast();
  try {
    if (state.playing || state.paused) {
      // 换页面后重新提取，必须先把旧的朗读停掉，否则“播放”会继续放上一个页面的内容
      await cmdStop();
    }
    await extractFromActiveTab();
  } catch (e) {
    queue = [];
    state.total = 0;
    state.chars = 0;
    state.title = '';
    state.error = String(e && e.message || e);
  } finally {
    state.loading = false;
    broadcast();
  }
  return { ok: !state.error, state: snapshot() };
}

async function cmdPlay(fromIndex) {
  try {
    state.error = '';
    let start = 0;

    if (!queue.length) {
      const tab = await getActiveTab();
      const back = await restoreForTab(tab);
      if (back) {
        start = state.index;          // 回到同一页面，接着上次的段落
      } else {
        await extractFromActiveTab();
        start = 0;
      }
    } else {
      const tab = await getActiveTab();
      const moved = tab && (
        (tab.id && state.tabId && tab.id !== state.tabId) ||
        (tab.url && state.url && tab.url !== state.url)
      );
      if (moved) {
        await extractFromActiveTab();
        start = 0;
      } else {
        start = Number(fromIndex) || 0;
      }
    }

    if (!queue.length) throw new Error('没有可朗读的内容，请重新提取当前页面');

    const params = buildParams();
    start = Math.min(Math.max(0, start), Math.max(0, queue.length - 1));

    segStarted = false;
    state.playing = true;
    state.paused = false;
    state.index = start;
    state.done = false;
    state.error = '';
    armPlayGuard();
    broadcast();

    await toOffscreen({
      type: 'PLAY',
      segments: queue.map(b => b.text),
      startIndex: start,
      params
    });

    return { ok: true, state: snapshot() };
  } catch (e) {
    state.playing = false;
    state.error = String(e && e.message || e);
    broadcast();
    return { ok: false, error: state.error, state: snapshot() };
  }
}

async function cmdPause() {
  clearPlayGuard();
  const st = await toOffscreen({ type: 'STATUS' }).catch(() => null);
  if (st && st.ok && !st.hasAudio) {
    // 引擎里其实没有音频（文档被回收过），用户按这个键的本意是“想听”，直接重播
    return cmdPlay(state.index || 0);
  }
  await toOffscreen({ type: 'PAUSE' });
  state.paused = true;
  broadcast();
  return { ok: true, state: snapshot() };
}

async function cmdResume() {
  // 已经切到别的页面时，继续播旧页面的音频没有意义，改为播当前页
  const tab = await getActiveTab();
  const samePage = tab && (!state.tabId ||
    (tab.id === state.tabId && (!state.url || tab.url === state.url)));
  if (!samePage) return cmdPlay(0);

  const r = await toOffscreen({ type: 'RESUME' });
  if (r && r.resumed === false) {
    // 引擎侧已经丢了音频（暂停太久文档被回收），从当前段重新起播
    return cmdPlay(state.index || 0);
  }
  state.paused = false;
  broadcast();
  return { ok: true, state: snapshot() };
}

async function cmdStop() {
  clearPlayGuard();
  await toOffscreen({ type: 'STOP' });
  state.playing = false;
  state.paused = false;
  state.done = false;
  broadcast();
  if (state.tabId) {
    chrome.tabs.sendMessage(state.tabId, { target: 'content', type: 'CLEAR_HIGHLIGHT' }).catch(() => {});
  }
  return { ok: true, state: snapshot() };
}

async function cmdToggle() {
  if (state.playing && !state.paused) return cmdPause();
  if (state.playing && state.paused) return cmdResume();
  return cmdPlay(state.index || 0);
}

async function cmdJump(index) {
  if (!queue.length) return cmdPlay(0);
  return cmdPlay(index);
}

/* ---------------- 事件处理 ---------------- */

async function handleBG(msg, sender) {
  if (!settingsLoaded) await loadSettings();
  await restoreSession();

try { chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}); } catch (e) { /* ignore */ }

  switch (msg.type) {
    case 'GET_STATE':
      return { ok: true, state: snapshot() };

    case 'CONTENT_READY': {
      const tabId = sender && sender.tab ? sender.tab.id : null;

      // 内容脚本在所有标签页都注入，只有“正在朗读的那一页”重新加载才需要重置
      if (!state.tabId) return { ok: true };
      if (tabId != null && tabId !== state.tabId) return { ok: true, ignored: true };

      // 同一标签页重新加载（F5 / 站内跳转）：页面 DOM 已换，一律从头开始
      persistFrozen = true;
      try {
        if (state.playing || state.paused) await cmdStop();
        queue = [];
        state.total = 0;
        state.chars = 0;
        state.index = 0;
        state.title = '';
        state.done = false;
        state.mode = '';
        state.playing = false;
        state.paused = false;
        broadcast();
      } finally {
        persistFrozen = false;
      }
      try { await chrome.storage.session.remove(SESSION_KEY); } catch (e) { /* ignore */ }
      return { ok: true };
    }

    case 'PICK_REGION': {
      try {
        // 从页面悬浮键触发时优先用消息来源的标签页，侧栏触发则取当前活动页
        const fromTab = sender && sender.tab ? sender.tab.id : null;
        const tab = fromTab ? { id: fromTab } : await getActiveTab();
        if (!tab || !tab.id) throw new Error('找不到活动标签页');

        const payload = { target: 'content', type: 'PICK_MODE' };
        try {
          await chrome.tabs.sendMessage(tab.id, payload);
        } catch (e1) {
          // 页面刚加载时内容脚本可能还没就绪，补注入一次
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/content.js'] });
          await chrome.tabs.sendMessage(tab.id, payload);
        }
        return { ok: true };
      } catch (e) {
        return { ok: false, error: '无法在该页面进入选取模式：' + String(e && e.message || e) };
      }
    }

    case 'SET_SELECTOR': {
      if (msg.cancelled) return { ok: true };
      try {
        const host = hostOf(msg.url || state.url);
        if (!host) throw new Error('拿不到当前域名');
        const map = Object.assign({}, settings.siteSelectors || {});
        map[host] = msg.selector;
        settings = mergeSettings({ siteSelectors: map });
        await saveSettings();
        broadcast();
        return await cmdPrepare();
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    }

    case 'CLEAR_SELECTOR': {
      try {
        const host = hostOf(msg.url || state.url);
        const map = Object.assign({}, settings.siteSelectors || {});
        delete map[host];
        settings = mergeSettings({ siteSelectors: map });
        await saveSettings();
        broadcast();
        return await cmdPrepare();
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    }

    case 'SELFTEST': {
      try {
        await ensureEngine();
        const params = buildParams(undefined, { style: '', rate: 1, pitch: 0 });
        const t0 = Date.now();
        const r = await toOffscreen({ type: 'SELFTEST', params });
        if (!r || !r.ok) throw new Error((r && r.error) || '合成没有返回音频');
        return { ok: true, ms: Date.now() - t0, engine: params.engine, voice: params.voice };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    }

    case 'GET_PLAYER': {
      const tabUrl = sender && sender.tab ? sender.tab.url : '';
      const allowed = hostAllowed(tabUrl);
      return {
        ok: true,
        playing: !!(state.playing && !state.paused),
        showFloat: !!settings.showFloat && allowed,
        allowed
      };
    }

    case 'PREPARE':
      return await cmdPrepare();

    case 'PLAY':
      return await cmdPlay(msg.index);

    case 'TOGGLE':
      return await cmdToggle();

    case 'PAUSE':
      return await cmdPause();

    case 'RESUME':
      return await cmdResume();

    case 'STOP':
      return await cmdStop();

    case 'NEXT':
      return await cmdJump(Math.min(state.index + 1, queue.length - 1));

    case 'PREV':
      return await cmdJump(Math.max(state.index - 1, 0));

    case 'JUMP':
      return await cmdJump(msg.index);

    case 'SET_SETTINGS': {
      const before = JSON.stringify({ v: settings.voice, e: settings.engine, r: settings.rate, p: settings.pitch, s: settings.style });
      const beforeUi = JSON.stringify({ f: settings.showFloat, m: settings.siteMode, w: settings.whitelist });
      settings = mergeSettings(msg.patch || {});
      await saveSettings();
      const afterUi = JSON.stringify({ f: settings.showFloat, m: settings.siteMode, w: settings.whitelist });
      if (beforeUi !== afterUi) pushPlayerToAll();
      const after = JSON.stringify({ v: settings.voice, e: settings.engine, r: settings.rate, p: settings.pitch, s: settings.style });
      if (before !== after && state.playing) {
        try {
          const params = buildParams();
          await toOffscreen({ type: 'PARAMS', params });
        } catch (e) { /* 参数不完整时保持静默 */ }
      }
      broadcast();
      return { ok: true, state: snapshot() };
    }

    case 'PREVIEW': {
      try {
        const voice = msg.voice;
        if (!voice) throw new Error('缺少音色');
        const params = buildParams(voice, { style: '' });
        if (state.playing && !state.paused) await cmdPause();
        await toOffscreen({
          type: 'PREVIEW',
          params,
          text: previewText(params.locale),
          voice
        });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    }

    case 'STOP_PREVIEW':
      await toOffscreen({ type: 'STOP_PREVIEW' });
      return { ok: true };

    case 'READ_SELECTION': {
      try {
        const tab = await getActiveTab();
        if (!tab || !tab.id) throw new Error('找不到活动标签页');
        const r = await chrome.tabs.sendMessage(tab.id, { target: 'content', type: 'GET_SELECTION' });
        const text = (r && r.text || '').trim();
        if (!text) throw new Error('没有选中文字');
        queue = [{ text }];
        state.tabId = tab.id;
        state.title = '选中文字';
        state.total = 1;
        state.chars = text.length;
        state.mode = 'selection';
        const params = buildParams();
        await toOffscreen({ type: 'PLAY', segments: [text], startIndex: 0, params });
        state.playing = true;
        state.paused = false;
        state.index = 0;
        state.error = '';
        broadcast();
        return { ok: true, state: snapshot() };
      } catch (e) {
        state.error = String(e && e.message || e);
        broadcast();
        return { ok: false, error: state.error, state: snapshot() };
      }
    }

    case 'RESET':
      queue = [];
      state = { title: '', url: '', total: 0, chars: 0, index: 0, playing: false, paused: false, mode: '', error: '', tabId: null, loading: false, done: false };
      broadcast();
      return { ok: true, state: snapshot() };

    default:
      return { ok: false, error: 'unknown message: ' + msg.type };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.target === 'bg') {
    handleBG(msg, sender)
      .then(r => sendResponse(r))
      .catch(e => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true;
  }

  if (msg.target === 'bg-event') {
    // 来自 offscreen 的播放事件
    if (msg.type === 'HEARTBEAT') {
      // 顺带用引擎真实状态对账，避免界面和声音不一致
      const enginePlaying = !!msg.hasAudio && !msg.paused;
      if (enginePlaying && !state.playing) {
        state.playing = true;
        state.paused = false;
        if (state.error) state.error = '';
        broadcast();
      } else if (enginePlaying && state.paused) {
        state.paused = false;
        broadcast();
      }
      return;
    }
    if (msg.type === 'SEGMENT_START') {
      segStarted = true;
      clearPlayGuard();
      if (state.error) state.error = '';
      state.index = msg.index;
      state.playing = true;
      state.paused = false;
      state.done = false;
      broadcast();
      if (settings.highlight && state.tabId) {
        chrome.tabs.sendMessage(state.tabId, { target: 'content', type: 'HIGHLIGHT', index: msg.index }).catch(() => {});
      }
    } else if (msg.type === 'ALL_END') {
      state.playing = false;
      state.paused = false;
      state.done = true;
      state.index = Math.max(0, queue.length - 1);
      broadcast();
      if (state.tabId) {
        chrome.tabs.sendMessage(state.tabId, { target: 'content', type: 'CLEAR_HIGHLIGHT' }).catch(() => {});
      }
    } else if (msg.type === 'PREVIEW_END') {
      chrome.runtime.sendMessage({ target: 'ui', type: 'PREVIEW_END', voice: msg.voice }).catch(() => {});
    } else if (msg.type === 'ERROR') {
      state.error = msg.message || '播放出错';
      if (!msg.stillPlaying) {
        state.playing = false;
        state.paused = false;
      }
      broadcast();
    }
  }
});

/* ---------------- 生命周期 ---------------- */

chrome.runtime.onInstalled.addListener(async () => {
  await loadSettings();
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (e) { /* ignore */ }
});

chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

loadSettings();

chrome.commands.onCommand.addListener(async (cmd) => {
  if (!settingsLoaded) await loadSettings();
  await restoreSession();
  if (cmd === 'toggle-play') await cmdToggle();
  else if (cmd === 'read-selection') await handleBG({ type: 'READ_SELECTION' });
});

// 切走标签页时停止高亮，但保持播放
chrome.tabs.onActivated.addListener(async (info) => {
  if (!state.playing || !state.tabId || info.tabId === state.tabId) return;
  chrome.tabs.sendMessage(state.tabId, { target: 'content', type: 'CLEAR_HIGHLIGHT' }).catch(() => {});
});
