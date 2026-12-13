/* Lumen Reader — side panel 逻辑 */

const $ = (s) => document.querySelector(s);
const TOKEN = window.LumenGec.TOKEN;
const GEC_VER = '2-143.0.3650.75';

const LOCALE_CN = {
  'zh-CN': '中文（简体）',
  'zh-TW': '中文（繁体·台湾）',
  'zh-HK': '中文（粤语·香港）',
  'en-US': '英语（美国）',
  'en-GB': '英语（英国）',
  'ja-JP': '日语',
  'ko-KR': '韩语',
  'fr-FR': '法语',
  'de-DE': '德语',
  'es-ES': '西班牙语',
  'es-MX': '西班牙语（墨西哥）',
  'ru-RU': '俄语',
  'it-IT': '意大利语',
  'pt-BR': '葡萄牙语（巴西）',
  'pt-PT': '葡萄牙语（葡萄牙）',
  'ar-SA': '阿拉伯语',
  'th-TH': '泰语',
  'vi-VN': '越南语',
  'id-ID': '印尼语',
  'hi-IN': '印地语',
  'nl-NL': '荷兰语',
  'pl-PL': '波兰语',
  'tr-TR': '土耳其语',
  'sv-SE': '瑞典语'
};

const VOICE_CN = {
  Xiaoxiao: '晓晓', Xiaoyi: '晓伊', Yunjian: '云健', Yunxi: '云希', Yunxia: '云夏',
  Yunyang: '云扬', Yunfeng: '云枫', Yunhao: '云皓', Yunye: '云野', Yunze: '云泽',
  Xiaochen: '晓辰', Xiaohan: '晓涵', Xiaomeng: '晓梦', Xiaomo: '晓墨', Xiaoqiu: '晓秋',
  Xiaorui: '晓睿', Xiaoshuang: '晓双', Xiaoxuan: '晓萱', Xiaoyan: '晓颜', Xiaoyou: '晓悠',
  Xiaobei: '晓北', Xiaoni: '晓妮', Xiaozhen: '晓臻',
  HsiaoChen: '曉臻', HsiaoYu: '曉雨', YunJhe: '雲哲',
  HiuGaai: '曉佳', HiuMaan: '曉曼', WanLung: '雲龍',
  XiaoxiaoMultilingual: '晓晓（多语）'
};

const STYLE_CN = {
  newscast: '新闻播报', 'newscast-casual': '新闻（轻松）', 'newscast-formal': '新闻（正式）',
  novel: '小说叙述', story: '故事讲述', 'narration-professional': '专业旁白',
  'narration-relaxed': '轻松旁白', documentary: '纪录片', 'documentary-narration': '纪录片旁白',
  calm: '平静', cheerful: '愉快', sad: '悲伤', angry: '生气', fearful: '恐惧',
  gentle: '温柔', serious: '严肃', lyrical: '抒情', affectionate: '亲切',
  disgruntled: '不满', embarrassed: '尴尬', whispering: '耳语', shouting: '呼喊',
  terrified: '惊恐', excited: '兴奋', hopeful: '期待', friendly: '友好',
  'sports-commentary': '体育解说', 'sports_commentary': '体育解说',
  'poetry-reading': '诗歌朗读', customerservice: '客服', 'chat-casual': '闲聊',
  assistant: '助手', unfriendly: '冷淡', empathetic: '共情', narration: '旁白'
};

let S = null;
let voices = [];
let favOnly = false;
let searchTerm = '';
let dragging = false;
let lastState = null;
let previewingVoice = null;
let curHost = '';

/* ---------------- 通信 ---------------- */

function bg(type, extra) {
  return chrome.runtime.sendMessage(Object.assign({ target: 'bg', type }, extra || {}))
    .then((r) => r || {})
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
}

async function save(patch) {
  const r = await bg('SET_SETTINGS', { patch });
  if (r && r.state) apply(r.state);
  return r;
}

/* ---------------- 音色 ---------------- */

function nickOf(id) {
  const seg = String(id).split('-');
  return seg[2] ? seg[2].replace(/Neural$/, '') : String(id);
}

function localeLabel(loc) {
  return LOCALE_CN[loc] ? `${LOCALE_CN[loc]} · ${loc}` : loc;
}

async function loadVoices(engine, force) {
  if (engine === 'azure') {
    if (!S.azureKey || !S.azureRegion) {
      voices = [];
      setHint('Azure 模式需要先填写 Key 与区域，填好后点「验证并加载音色」。', 'err');
      return [];
    }
  }

  const cacheKey = engine === 'azure'
    ? `voices:azure:${String(S.azureRegion).trim().toLowerCase()}:${String(S.azureKey).slice(0, 12)}`
    : 'voices:edge';

  if (!force) {
    try {
      const got = await chrome.storage.local.get(cacheKey);
      const c = got[cacheKey];
      if (c && Array.isArray(c.list) && c.list.length && Date.now() - c.ts < 86400000) {
        voices = c.list;
        return voices;
      }
    } catch (e) { /* ignore */ }
  }

  let list = [];

  if (engine === 'edge') {
    const gec = window.LumenGec.secMsGec();
    const url = `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list` +
      `?trustedclienttoken=${TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${GEC_VER}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Edge 音色列表加载失败（HTTP ${res.status}）`);
    const arr = await res.json();
    if (!Array.isArray(arr)) throw new Error('Edge 音色列表格式异常');
    list = arr.map((v) => ({
      id: v.ShortName,
      locale: v.Locale,
      gender: v.Gender,
      styles: []
    })).filter((v) => v.id && v.locale);
  } else {
    const region = String(S.azureRegion).trim().toLowerCase();
    if (!/^[a-z0-9]{3,}$/.test(region)) throw new Error('区域代码不合法，例如 eastasia / chinaeast2');
    const res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/voices/list`, {
      headers: { 'Ocp-Apim-Subscription-Key': S.azureKey }
    });
    if (res.status === 401) throw new Error('Azure 401：Key 或区域不正确');
    if (!res.ok) throw new Error(`Azure 音色列表加载失败（HTTP ${res.status}）`);
    const arr = await res.json();
    if (!Array.isArray(arr)) throw new Error('Azure 音色列表格式异常');
    list = arr.map((v) => ({
      id: v.ShortName,
      locale: v.Locale,
      gender: v.Gender,
      styles: Array.isArray(v.StyleList) ? v.StyleList.slice() : []
    })).filter((v) => v.id && v.locale);
  }

  if (!list.length) throw new Error('没有取到可用音色');

  voices = list;
  try {
    await chrome.storage.local.set({ [cacheKey]: { ts: Date.now(), list } });
  } catch (e) { /* ignore */ }

  return list;
}

/* ---------------- 渲染 ---------------- */

function apply(state) {
  if (!state) return;
  lastState = state;
  S = state.settings;

  if (!dragging) {
    $('#rate').value = S.rate;
    $('#pitch').value = S.pitch;
  }
  $('#rateVal').textContent = Number(S.rate).toFixed(2) + '×';
  $('#pitchVal').textContent = (S.pitch > 0 ? '+' : '') + S.pitch + '%';

  $('#pageTitle').textContent = state.title || '未载入页面';
  const sub = [];
  if (state.total) sub.push(`${state.total} 段`);
  if (state.chars) sub.push(`${state.chars} 字`);
  if (state.mode === 'container') sub.push('已提取正文');
  else if (state.mode === 'body') sub.push('整页朗读');
  else if (state.mode === 'selection') sub.push('选中文字');
  $('#pageSub').textContent = sub.length ? sub.join(' · ') : '—';

  const total = state.total || 0;
  const idx = state.index || 0;
  $('#progText').textContent = total ? `${Math.min(idx + 1, total)} / ${total}` : '0 / 0';
  const pct = total ? Math.min(100, ((idx + (state.playing ? 0.6 : 0)) / total) * 100) : 0;
  $('#bar').style.width = pct + '%';

  const playing = !!state.playing && !state.paused;
  $('#icoPlay').classList.toggle('hidden', playing);
  $('#icoPause').classList.toggle('hidden', !playing);

  let eta = '—';
  if (total && state.chars) {
    const avg = state.chars / total;
    const cps = 4.4 * (Number(S.rate) || 1);
    if (state.done) eta = '已读完';
    else if (state.playing || state.paused) eta = `剩余 ${fmtDur((avg * Math.max(0, total - idx)) / cps)}`;
    else eta = `共约 ${fmtDur(state.chars / cps)}`;
  }
  $('#eta').textContent = eta;

  renderSel();

  const alertEl = $('#alert');
  if (state.error) {
    alertEl.textContent = state.error;
    alertEl.classList.remove('hidden');
  } else {
    alertEl.classList.add('hidden');
  }

  // 设置面板控件
  $('#optHighlight').checked = !!S.highlight;
  $('#optFavFirst').checked = !!S.favFirst;
  $('#optForceFull').checked = !!S.forceFull;
  $('#optFloat').checked = S.showFloat !== false;
  $('#siteModeSeg').querySelectorAll('button').forEach((b) => {
    b.classList.toggle('on', b.dataset.m === (S.siteMode || 'all'));
  });
  const wl = $('#whitelist');
  if (document.activeElement !== wl) wl.value = (S.whitelist || []).join('\n');
  $('#azureKey').value = S.azureKey || '';
  $('#azureRegion').value = S.azureRegion || '';
  document.querySelectorAll('#engineSeg button').forEach((b) => {
    b.classList.toggle('on', b.dataset.e === S.engine);
  });
}

function fmtDur(sec) {
  if (!isFinite(sec) || sec <= 0) return '0 秒';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m <= 0) return `${Math.max(1, s)} 秒`;
  return `${m} 分${s ? ' ' + s + ' 秒' : ''}`;
}

function renderLocales() {
  const sel = $('#locale');
  sel.innerHTML = '';
  const counts = new Map();
  voices.forEach((v) => {
    if (!v || !v.locale) return;
    counts.set(v.locale, (counts.get(v.locale) || 0) + 1);
  });
  const locs = [...counts.keys()].sort((a, b) => {
    const ca = a.startsWith('zh');
    const cb = b.startsWith('zh');
    if (ca !== cb) return ca ? -1 : 1;
    return a.localeCompare(b);
  });

  sel.appendChild(new Option('全部语言', 'all'));
  locs.forEach((l) => sel.appendChild(new Option(`${localeLabel(l)}  (${counts.get(l)})`, l)));
  sel.value = (S.locale === 'all' || locs.includes(S.locale)) ? S.locale : 'all';
}

function syncGenderUI() {
  document.querySelectorAll('#genderSeg button').forEach((b) => {
    b.classList.toggle('on', b.dataset.g === S.gender);
  });
}

function currentVoice() {
  return voices.find((v) => v.id === S.voice[S.engine]) || null;
}

function renderStyles() {
  const sel = $('#style');
  const note = $('#styleNote');
  sel.innerHTML = '';

  if (S.engine === 'edge') {
    sel.appendChild(new Option('Edge 通道不支持风格', ''));
    sel.disabled = true;
    sel.title = '微软 Edge 在线通道不接受 express-as 风格参数（请求会被直接断开）。切到 Azure 引擎即可调节风格。';
    if (note) note.textContent = '仅 Azure';
    return;
  }

  sel.disabled = false;
  if (note) note.textContent = '';

  const v = currentVoice();
  let styles = (v && v.styles ? v.styles.slice() : []);
  styles = [...new Set(styles.filter(Boolean))];

  sel.appendChild(new Option(styles.length ? '默认（不加风格）' : '该音色无风格', ''));
  styles.forEach((s) => sel.appendChild(new Option(STYLE_CN[s] || s, s)));
  sel.value = styles.includes(S.style) ? S.style : '';
  sel.title = '风格列表来自该 Azure 音色的 StyleList';
}

function makeItem(v, isFav) {
  const el = document.createElement('div');
  el.className = 'vitem' + (v.id === S.voice[S.engine] ? ' active' : '');
  el.dataset.id = v.id;

  const info = document.createElement('div');
  info.className = 'vinfo';

  const nameRow = document.createElement('div');
  nameRow.className = 'vname';

  const nick = nickOf(v.id);
  const cn = VOICE_CN[nick];
  const main = document.createElement('span');
  main.textContent = cn || nick;
  nameRow.appendChild(main);

  if (cn) {
    const i = document.createElement('i');
    i.textContent = nick;
    nameRow.appendChild(i);
  }

  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = v.gender === 'Female' ? '女' : (v.gender === 'Male' ? '男' : '—');
  nameRow.appendChild(badge);

  info.appendChild(nameRow);

  const subLine = document.createElement('div');
  subLine.className = 'vsub';
  const styleLabel = v.styles && v.styles[0] ? (STYLE_CN[v.styles[0]] || v.styles[0]) : '通用';
  subLine.textContent = `${v.locale} · ${styleLabel}`;
  info.appendChild(subLine);

  el.appendChild(info);

  const pv = document.createElement('span');
  pv.className = 'playv' + (previewingVoice === v.id ? ' on' : '');
  pv.dataset.preview = v.id;
  pv.title = '试听这个音色';
  pv.innerHTML = '<svg class="ico-play" viewBox="0 0 24 24"><path d="M9 6.4v11.2L18.2 12z"/></svg>' +
    '<svg class="ico-stop" viewBox="0 0 24 24"><rect x="7.6" y="7.6" width="8.8" height="8.8" rx="1.6"/></svg>';
  el.appendChild(pv);

  const star = document.createElement('span');
  star.className = 'star' + (isFav ? ' on' : '');
  star.textContent = isFav ? '★' : '☆';
  star.title = isFav ? '取消收藏' : '收藏为常用音色';
  el.appendChild(star);

  return el;
}

function renderList() {
  const listEl = $('#list');
  listEl.innerHTML = '';
  if (!S) return;

  const favs = (S.favorites && S.favorites[S.engine]) || [];
  const favSet = new Set(favs);

  let arr = voices.filter((v) => (S.locale === 'all' || v.locale === S.locale) &&
    (S.gender === 'all' || v.gender === S.gender));

  if (searchTerm) {
    const q = searchTerm.toLowerCase();
    arr = arr.filter((v) => v.id.toLowerCase().includes(q) ||
      v.locale.toLowerCase().includes(q) ||
      (VOICE_CN[nickOf(v.id)] || '').includes(searchTerm));
  }

  if (favOnly) arr = arr.filter((v) => favSet.has(v.id));

  $('#vcount').textContent = arr.length ? `(${arr.length})` : '';

  if (!arr.length) {
    const e = document.createElement('div');
    e.className = 'empty';
    e.textContent = voices.length
      ? (searchTerm ? '没有匹配的音色，换个关键词' : '这个语言/性别下没有音色')
      : '音色列表还没加载，去设置里检查引擎';
    listEl.appendChild(e);
    return;
  }

  const fav = arr.filter((v) => favSet.has(v.id))
    .sort((a, b) => favs.indexOf(a.id) - favs.indexOf(b.id));
  const rest = arr.filter((v) => !favSet.has(v.id))
    .sort((a, b) => a.id.localeCompare(b.id));

  if (S.favFirst && fav.length) {
    const g = document.createElement('div');
    g.className = 'vgroup';
    g.textContent = '我的收藏';
    listEl.appendChild(g);
    fav.forEach((v) => listEl.appendChild(makeItem(v, true)));

    if (rest.length) {
      const g2 = document.createElement('div');
      g2.className = 'vgroup';
      g2.textContent = '全部音色';
      listEl.appendChild(g2);
    }
    rest.forEach((v) => listEl.appendChild(makeItem(v, false)));
  } else {
    [...fav, ...rest]
      .sort((a, b) => {
        if (a.id === S.voice[S.engine]) return -1;
        if (b.id === S.voice[S.engine]) return 1;
        return a.id.localeCompare(b.id);
      })
      .forEach((v) => listEl.appendChild(makeItem(v, favSet.has(v.id))));
  }
}

function updatePreviewUI() {
  document.querySelectorAll('#list .playv').forEach((el) => {
    el.classList.toggle('on', el.dataset.preview === previewingVoice);
  });
}

function parseWhitelist(text) {
  return [...new Set(
    String(text || '')
      .split(/[\n,，;；\s]+/)
      .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter(Boolean)
  )];
}

async function currentHost() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return '';
    if (!/^https?:/i.test(tab.url)) return '';
    return new URL(tab.url).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

function renderSel() {
  if (!S) return;
  const sel = (S.siteSelectors || {})[curHost] || '';
  const hint = $('#selHint');
  if (hint) hint.textContent = sel ? '本页已指定：' + sel : '未指定，使用自动识别';
  const btn = $('#btnClearSel');
  if (btn) btn.classList.toggle('hidden', !sel);
}

function renderSiteMode() {
  if (!S) return;
  $('#siteModeSeg').querySelectorAll('button').forEach((b) => {
    b.classList.toggle('on', b.dataset.m === (S.siteMode || 'all'));
  });
  const wl = $('#whitelist');
  if (document.activeElement !== wl) wl.value = (S.whitelist || []).join('\n');
}

function setSiteHint(text, cls) {
  const el = $('#siteHint');
  if (!el) return;
  el.textContent = text;
  el.className = 'hint' + (cls ? ' ' + cls : '');
}

function setHint(text, cls) {
  const el = $('#azureHint');
  if (!el) return;
  el.textContent = text;
  el.className = 'hint' + (cls ? ' ' + cls : '');
}

function normalizeLocale() {
  if (!S) return;
  const set = new Set(voices.map((v) => v.locale));
  if (S.locale !== 'all' && !set.has(S.locale)) {
    const fallback = [...set].find((l) => l.startsWith('zh')) || [...set][0] || 'all';
    S.locale = fallback;
    chrome.runtime.sendMessage({ target: 'bg', type: 'SET_SETTINGS', patch: { locale: fallback } }).catch(() => {});
  }
}

function autoPickVoice() {
  const favs = (S.favorites && S.favorites[S.engine]) || [];
  const cands = voices.filter((v) => (S.locale === 'all' || v.locale === S.locale) &&
    (S.gender === 'all' || v.gender === S.gender));
  if (!cands.length) return Promise.resolve();
  if (cands.some((v) => v.id === S.voice[S.engine])) return Promise.resolve();
  const target = cands.find((v) => favs.includes(v.id)) || cands[0];
  return save({ voice: { [S.engine]: target.id } });
}

/* ---------------- 事件 ---------------- */

function bind() {
  $('#btnPlay').addEventListener('click', () => bg('TOGGLE'));
  $('#btnPrev').addEventListener('click', () => bg('PREV'));
  $('#btnNext').addEventListener('click', () => bg('NEXT'));

  $('#rate').addEventListener('input', (e) => {
    dragging = true;
    $('#rateVal').textContent = Number(e.target.value).toFixed(2) + '×';
  });
  $('#rate').addEventListener('change', (e) => {
    dragging = false;
    save({ rate: Number(e.target.value) });
  });

  $('#pitch').addEventListener('input', (e) => {
    dragging = true;
    const v = Number(e.target.value);
    $('#pitchVal').textContent = (v > 0 ? '+' : '') + v + '%';
  });
  $('#pitch').addEventListener('change', (e) => {
    dragging = false;
    save({ pitch: Number(e.target.value) });
  });

  $('#style').addEventListener('change', (e) => save({ style: e.target.value }));

  $('#locale').addEventListener('change', async (e) => {
    await save({ locale: e.target.value });
    await autoPickVoice();
    renderList();
    renderStyles();
  });

  $('#genderSeg').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    await save({ gender: b.dataset.g });
    syncGenderUI();
    await autoPickVoice();
    renderList();
  });

  $('#search').addEventListener('input', (e) => {
    searchTerm = e.target.value.trim();
    renderList();
  });

  $('#favOnly').addEventListener('click', () => {
    favOnly = !favOnly;
    $('#favOnly').classList.toggle('on', favOnly);
    renderList();
  });

  $('#list').addEventListener('click', async (e) => {
    const item = e.target.closest('.vitem');
    if (!item) return;
    const id = item.dataset.id;
    if (!id) return;

    if (e.target.closest('.playv')) {
      const vid = e.target.closest('.playv').dataset.preview;
      if (previewingVoice === vid) {
        previewingVoice = null;
        updatePreviewUI();
        bg('STOP_PREVIEW');
      } else {
        previewingVoice = vid;
        updatePreviewUI();
        const r = await bg('PREVIEW', { voice: vid });
        if (!r.ok) {
          previewingVoice = null;
          updatePreviewUI();
          const a = $('#alert');
          a.textContent = r.error || '试听失败';
          a.classList.remove('hidden');
        }
      }
      return;
    }

    if (e.target.closest('.star')) {
      let arr = ((S.favorites && S.favorites[S.engine]) || []).slice();
      if (arr.includes(id)) arr = arr.filter((x) => x !== id);
      else arr.unshift(id);
      await save({ favorites: { [S.engine]: arr } });
      renderList();
      return;
    }

    await save({ voice: { [S.engine]: id } });
    renderList();
    renderStyles();
  });

  // 设置抽屉
  const openSheet = () => {
    $('#mask').classList.add('on');
    $('#sheet').classList.add('on');
  };
  const closeSheet = () => {
    $('#mask').classList.remove('on');
    $('#sheet').classList.remove('on');
  };

  $('#btnSettings').addEventListener('click', openSheet);
  $('#btnClose').addEventListener('click', closeSheet);
  $('#mask').addEventListener('click', closeSheet);

  $('#engineSeg').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || b.dataset.e === S.engine) return;
    previewingVoice = null;
    await save({ engine: b.dataset.e });
    try {
      await loadVoices(S.engine);
      normalizeLocale();
      renderLocales();
      syncGenderUI();
      await autoPickVoice();
      renderList();
      renderStyles();
      setHint(S.engine === 'azure' ? `已加载 ${voices.length} 个 Azure 音色` : `已加载 ${voices.length} 个 Edge 音色`, 'ok');
    } catch (err) {
      voices = [];
      renderList();
      setHint(String(err.message || err), 'err');
    }
  });

  $('#azureKey').addEventListener('change', (e) => {
    save({ azureKey: e.target.value.trim() }).then(() => {
      chrome.storage.local.remove(['voices:azure:' + String(S.azureRegion).trim().toLowerCase() + ':' + String(S.azureKey).slice(0, 12)]).catch(() => {});
    });
  });

  $('#azureRegion').addEventListener('change', (e) => {
    save({ azureRegion: e.target.value.trim().toLowerCase() });
  });


  $('#btnVerify').addEventListener('click', async () => {
    setHint('正在验证…');
    try {
      await loadVoices('azure', true);
      normalizeLocale();
      renderLocales();
      await autoPickVoice();
      renderList();
      renderStyles();
      setHint(`验证成功，已加载 ${voices.length} 个音色`, 'ok');
    } catch (err) {
      setHint(String(err.message || err), 'err');
    }
  });

  $('#optHighlight').addEventListener('change', (e) => save({ highlight: e.target.checked }));
  $('#optFavFirst').addEventListener('change', (e) => {
    save({ favFirst: e.target.checked }).then(renderList);
  });
  $('#optForceFull').addEventListener('change', async (e) => {
    await save({ forceFull: e.target.checked });
    await prepare();
  });
  $('#optFloat').addEventListener('change', (e) => save({ showFloat: e.target.checked }));

  $('#siteModeSeg').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || b.dataset.m === S.siteMode) return;
    await save({ siteMode: b.dataset.m });
    renderSiteMode();
  });

  $('#whitelist').addEventListener('change', (e) => {
    save({ whitelist: parseWhitelist(e.target.value) });
  });

  $('#btnAddHost').addEventListener('click', async () => {
    const host = await currentHost();
    if (!host) {
      setSiteHint('当前页面不是普通网页，无法加入白名单', 'err');
      return;
    }
    const list = new Set(parseWhitelist($('#whitelist').value));
    list.add(host);
    $('#whitelist').value = [...list].join('\n');
    await save({ whitelist: [...list] });
    setSiteHint('已加入：' + host, 'ok');
    if ((S.siteMode || 'all') === 'whitelist') await prepare();
  });

  $('#btnReextract').addEventListener('click', async () => {
    closeSheet();
    await prepare();
  });

  $('#btnPick').addEventListener('click', async () => {
    closeSheet();
    const r = await bg('PICK_REGION');
    if (!r.ok) {
      const a = $('#alert');
      a.textContent = r.error || '无法进入选取模式';
      a.classList.remove('hidden');
    }
  });

  $('#btnClearSel').addEventListener('click', async () => {
    closeSheet();
    const r = await bg('CLEAR_SELECTOR');
    if (!r.ok && r.error) {
      const a = $('#alert');
      a.textContent = r.error;
      a.classList.remove('hidden');
    }
  });

  $('#btnSelfTest').addEventListener('click', async () => {
    const el = $('#engineHint');
    el.textContent = '正在自检：确认音频引擎与当前音色是否可用…';
    el.className = 'hint';
    const r = await bg('SELFTEST');
    if (r.ok) {
      el.textContent = `自检通过：${r.engine} · ${r.voice} · ${r.ms}ms`;
      el.className = 'hint ok';
    } else {
      el.textContent = '自检失败：' + (r.error || '未知错误');
      el.className = 'hint err';
    }
  });

  $('#btnReadSel').addEventListener('click', async () => {
    closeSheet();
    const r = await bg('READ_SELECTION');
    if (!r.ok && r.error) {
      const a = $('#alert');
      a.textContent = r.error;
      a.classList.remove('hidden');
    }
  });

  // 切标签页 / 页面刷新后，侧栏显示的“本页指定”要跟着变
  try {
    chrome.tabs.onActivated.addListener(async () => {
      curHost = (await currentHost()) || '';
      renderSel();
    });
    chrome.tabs.onUpdated.addListener(async (tabId, info) => {
      if (!info || info.status !== 'complete') return;
      curHost = (await currentHost()) || '';
      renderSel();
    });
  } catch (e) { /* ignore */ }

  // 状态广播
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.target !== 'ui') return;
    if (msg.type === 'STATE') apply(msg.state);
    else if (msg.type === 'PREVIEW_END') {
      if (!msg.voice || msg.voice === previewingVoice) {
        previewingVoice = null;
        updatePreviewUI();
      }
    }
  });
}

async function prepare() {
  const r = await bg('PREPARE');
  if (r && r.state) apply(r.state);
  if (r && !r.ok && r.error) {
    const a = $('#alert');
    a.textContent = r.error;
    a.classList.remove('hidden');
  }
}

/* ---------------- 启动 ---------------- */

(async function init() {
  curHost = (await currentHost()) || '';
  const r = await bg('GET_STATE');
  apply(r.state);
  bind();

  try {
    await loadVoices(S.engine);
    normalizeLocale();
    renderLocales();
    syncGenderUI();
    await autoPickVoice();
    renderList();
    renderStyles();
  } catch (err) {
    setHint(String(err.message || err), 'err');
    renderList();
  }

  if (!r.state || !r.state.total) await prepare();
})();
