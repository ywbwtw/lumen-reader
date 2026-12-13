/* Lumen Reader — content script
 * 正文提取（精确到句的字符偏移）、句子级高亮跟随、页面悬浮播放按钮
 */

(() => {
  if (window.__lumenReaderInjected) return;
  window.__lumenReaderInjected = true;

  const SKIP_SEL = [
    'nav', 'footer', 'header', 'aside', 'form', 'button', 'select', 'input', 'textarea',
    'script', 'style', 'noscript', 'iframe', 'svg', 'canvas', 'video', 'audio',
    '[aria-hidden="true"]', '[hidden]',
    '.comment', '.comments', '.sidebar', '.side-bar', '.ad', '.ads', '.advert', '.advertisement',
    '.share', '.related', '.recommend', '.breadcrumb', '.pagination', '.pager', '.toolbar',
    '.menu', '.nav', '.footer', '.header', '.copyright', '.bottom', '.topbar',
    '.post-nav', '.chapter-nav', '.readtool', '.read_tool', '.notice', '.tips', '.error-page'
  ].join(',');

  const CANDIDATES = [
    'article', 'main', '[role="main"]', '[itemprop="articleBody"]',
    '#content', '#chapterContent', '#chaptercontent', '#article-content', '#articleContent',
    '#booktext', '#BookText', '#htmlContent', '#nr1', '#nr', '#read-content', '#readcontent',
    '#txtContent', '#acontent', '.article-content', '.article-body', '.post-content',
    '.entry-content', '.read-content', '.reading-content', '.chapter-content', '.novel-content',
    '.txtnav', '.box_con', '.booktxt', '.showtxt', '.content', '.article', '.text-content',
    '.detail-content', '.rich_media_content', '.markdown-body',
    '.chapter_content_box', '#chapter_content_box', '.chapter_box', '.chapter-content-box',
    '.read_chapterContent', '.novel-content-box', '.article_content'
  ];

  // 段内噪声（段落评论数、点赞数之类），朗读时排除
  const NOISE_SEL = '.z, [class*="count_"], .comment-count, .like-count, .vote-count, .read-count, [data-count]';

  const LEAF_SEL = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, dd, figcaption';

  const CHUNK_MAX = 110;   // 每段朗读文本的目标上限（字），约 2-3 句、3-4 行

  let playBlocks = [];     // [{ text, el, segs, cs, ce }]
  let activeRange = null;
  let overlayHost = null;
  let floatHost = null;
  let floatBtn = null;
  let floatMoved = false;

  /* ---------- 基础 ---------- */

  function clean(s) {
    return String(s || '').replace(/\u00a0/g, ' ').replace(/[\t ]+/g, ' ').trim();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.offsetParent === null) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      if (parseFloat(cs.opacity || '1') < 0.05) return false;
    }
    return true;
  }

  function linkDensity(el, len) {
    if (!len) return 1;
    const as = el.querySelectorAll('a');
    const limit = Math.min(as.length, 300);
    let n = 0;
    for (let i = 0; i < limit; i++) n += (as[i].innerText || '').length;
    return n / len;
  }

  /* ---------- 选容器 ---------- */

  function pickContainer() {
    const bodyLen = clean(document.body.innerText).length;

    // 已知选择器命中的元素，加权
    const priority = new Set();
    for (const sel of CANDIDATES) {
      let list;
      try { list = document.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of list) {
        if (el === document.body) continue;
        priority.add(el);
      }
    }

    // 粗筛：文本够长、子元素不过多（用 textContent 估长度，避免反复触发 layout）
    const pool = [];
    const all = document.body.querySelectorAll('div, section, article, main, td');
    for (const el of all) {
      if (el.closest(SKIP_SEL)) continue;
      const len = (el.textContent || '').length;
      if (!priority.has(el)) {
        if (len < 300) continue;
        if (el.children.length > 160) continue;
      }
      pool.push({ el, len });
    }

    pool.sort((a, b) => b.len - a.len);
    const shortlist = pool.slice(0, 60);

    let best = null;
    for (const item of shortlist) {
      const el = item.el;
      if (!isVisible(el)) continue;
      const text = clean(el.innerText);
      const len = text.length;
      if (len < 240) continue;

      const ld = linkDensity(el, len);
      if (ld > 0.45) continue;

      let score = len * (1 - ld);
      if (el.querySelectorAll('p').length >= 3) score *= 1.28;

      const cls = ((typeof el.className === 'string' ? el.className : '') + ' ' + (el.id || '')).toLowerCase();
      if (/content|chapter|article|novel|read|text|story|book|main/.test(cls)) score *= 1.3;
      if (priority.has(el)) score *= 1.15;
      if (el.querySelectorAll('a, button').length > 25) score *= 0.75;

      if (!best || score > best.score) best = { el, score, len };
    }

    if (best && (!bodyLen || best.len / bodyLen >= 0.08)) {
      return { el: best.el, mode: 'container' };
    }
    return { el: document.body, mode: 'body' };
  }

  /* ---------- 文本节点映射（用于精确 Range） ---------- */

  function buildInfo(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        const tag = p.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA') {
          return NodeFilter.FILTER_REJECT;
        }
        if (p.closest(SKIP_SEL)) return NodeFilter.FILTER_REJECT;
        if (p.closest(NOISE_SEL)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const segs = [];
    let raw = '';
    let node;
    while ((node = walker.nextNode())) {
      const t = node.nodeValue;
      segs.push({ node, start: raw.length, end: raw.length + t.length });
      raw += t;
    }
    return { raw, segs };
  }

  /* ---------- 切句 + 打包 ---------- */

  const SENT_END = '。！？!?…';
  const TRAIL = '”"’\')）」』】》';

  function splitSentences(raw) {
    const spans = [];
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (SENT_END.indexOf(ch) !== -1) {
        let j = i + 1;
        while (j < raw.length && TRAIL.indexOf(raw[j]) !== -1) j++;
        spans.push([start, j]);
        start = j;
        i = j - 1;
      } else if (ch === '\n') {
        spans.push([start, i]);
        start = i + 1;
      } else if (ch === '；' || ch === ';') {
        spans.push([start, i + 1]);
        start = i + 1;
      }
    }
    if (start < raw.length) spans.push([start, raw.length]);
    return spans.filter(([s, e]) => e > s);
  }

  function packSpans(spans, max) {
    const out = [];
    let cur = null;
    for (const [s, e] of spans) {
      if (!cur) cur = [s, e];
      else if (e - cur[0] <= max) cur[1] = e;
      else { out.push(cur); cur = [s, e]; }
    }
    if (cur) out.push(cur);
    return out;
  }

  function hardCut(raw, s, e, max) {
    if (e - s <= max * 1.6) return [[s, e]];
    const parts = [];
    let cur = s;
    while (cur < e) {
      parts.push([cur, Math.min(cur + max, e)]);
      cur += max;
    }
    return parts;
  }

  function chunksOf(info) {
    const { raw } = info;
    if (!raw || !raw.trim()) return [];

    const spans = packSpans(splitSentences(raw), CHUNK_MAX);
    const out = [];

    for (const [s, e] of spans) {
      for (const [cs, ce] of hardCut(raw, s, e, CHUNK_MAX)) {
        const text = clean(raw.slice(cs, ce));
        if (text.length < 4) continue;
        out.push({ text, cs, ce });
      }
    }
    return out;
  }

  /* ---------- 提取 ---------- */

  function extract(forceFull, selector) {
    try {
      let pick = null;
      let selectorBroken = false;

      if (!forceFull && selector) {
        try {
          const el = document.querySelector(selector);
          if (el) pick = { el, mode: 'manual' };
          else selectorBroken = true;
        } catch (e) {
          selectorBroken = true;
        }
      }
      if (!pick) pick = forceFull ? { el: document.body, mode: 'body' } : pickContainer();

      const container = pick.el;

      const items = [];
      const nodes = container.querySelectorAll(LEAF_SEL);
      for (const el of nodes) {
        if (el.closest(SKIP_SEL)) continue;
        if (!isVisible(el)) continue;
        if (el.querySelector(LEAF_SEL)) continue;   // 只取最内层块
        const info = buildInfo(el);
        if (info.raw.trim().length < 8) continue;
        items.push({ el, info });
      }

      const rawTotal = items.reduce((a, b) => a + b.info.raw.length, 0);
      const wholeInfo = buildInfo(container);
      if (items.length < 3 || rawTotal < wholeInfo.raw.length * 0.5) {
        items.length = 0;
        items.push({ el: container, info: wholeInfo });
      }

      const blocks = [];
      for (const it of items) {
        for (const c of chunksOf(it.info)) {
          blocks.push({ text: c.text, el: it.el, segs: it.info.segs, cs: c.cs, ce: c.ce });
        }
      }

      playBlocks = blocks;
      const chars = blocks.reduce((a, b) => a + b.text.length, 0);

      return {
        ok: blocks.length > 0,
        title: document.title || location.hostname,
        mode: pick.mode,
        selectorBroken,
        chars,
        total: blocks.length,
        preview: blocks.slice(0, 2).map(b => b.text).join('  ').slice(0, 100),
        blocks: blocks.map((b, i) => ({ i, text: b.text }))
      };
    } catch (err) {
      return { ok: false, error: '提取失败：' + (err && err.message || err), blocks: [] };
    }
  }

  /* ---------- Range 构建 ---------- */

  function makeRange(el, segs, cs, ce) {
    if (!el || !el.isConnected || !segs || !segs.length) return null;
    let startNode = null, startOff = 0, endNode = null, endOff = 0;

    for (const s of segs) {
      if (!startNode && cs < s.end) {
        startNode = s.node;
        startOff = Math.max(0, Math.min(s.node.nodeValue.length, cs - s.start));
      }
      if (ce <= s.end) {
        endNode = s.node;
        endOff = Math.max(0, Math.min(s.node.nodeValue.length, ce - s.start));
        break;
      }
    }
    if (!startNode || !endNode) return null;
    if (endOff <= startOff && startNode === endNode) {
      endOff = Math.min(startNode.nodeValue.length, startOff + 1);
    }

    const r = document.createRange();
    try {
      r.setStart(startNode, startOff);
      r.setEnd(endNode, endOff);
    } catch (e) {
      return null;
    }
    return r;
  }

  /* ---------- 高亮遮罩 ---------- */

  function ensureOverlay() {
    if (overlayHost && overlayHost.isConnected) return overlayHost;
    overlayHost = document.createElement('div');
    overlayHost.id = '__lumen_highlight__';
    overlayHost.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;pointer-events:none;z-index:2147483645;';
    (document.body || document.documentElement).appendChild(overlayHost);
    return overlayHost;
  }

  function paint(range) {
    if (!range) return;
    const host = ensureOverlay();
    const rects = range.getClientRects();
    const n = Math.min(rects.length, 24);

    while (host.children.length > n) host.removeChild(host.lastChild);
    while (host.children.length < n) {
      const d = document.createElement('div');
      d.style.cssText = 'position:fixed;border-radius:5px;background:rgba(96,140,255,0.18);' +
        'box-shadow:0 0 0 3px rgba(96,140,255,0.18);transition:opacity .18s;';
      host.appendChild(d);
    }

    for (let i = 0; i < n; i++) {
      const r = rects[i];
      const c = host.children[i];
      if (!r || (r.width === 0 && r.height === 0)) { c.style.opacity = '0'; continue; }
      c.style.opacity = '1';
      c.style.left = r.left + 'px';
      c.style.top = r.top + 'px';
      c.style.width = r.width + 'px';
      c.style.height = r.height + 'px';
    }
  }

  function clearHighlight() {
    activeRange = null;
    if (overlayHost && overlayHost.isConnected) overlayHost.textContent = '';
  }

  function scrollToRange(range) {
    const r = range.getBoundingClientRect();
    const h = window.innerHeight;
    if (r.top > h * 0.12 && r.bottom < h * 0.72) return;   // 已在舒适区，不打断阅读
    const target = window.scrollY + r.top - h * 0.34;
    try {
      window.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
    } catch (e) {
      window.scrollTo(0, Math.max(0, target));
    }
  }

  function highlight(index) {
    // 页面刷新后 content 重新注入，映射丢失时自动重建一次
    if (!playBlocks.length) {
      try { extract(false); } catch (e) { return; }
    }
    const item = playBlocks[index];
    if (!item) return;
    const range = makeRange(item.el, item.segs, item.cs, item.ce);
    if (!range) return;

    activeRange = range;
    scrollToRange(range);
    paint(range);

    let frames = 0;
    const tick = () => {
      if (activeRange !== range) return;
      paint(range);
      if (++frames < 45) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  window.addEventListener('scroll', () => {
    if (activeRange) paint(activeRange);
  }, { passive: true });

  window.addEventListener('resize', () => {
    if (activeRange) paint(activeRange);
  }, { passive: true });

  /* ---------- 手动指定正文区域 ---------- */

  let picking = false;
  let pickCleanup = null;

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      const idSel = '#' + CSS.escape(el.id);
      try { if (document.querySelectorAll(idSel).length === 1) return idSel; } catch (e) { /* ignore */ }
    }
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 6) {
      let part = cur.tagName.toLowerCase();
      const cls = (typeof cur.className === 'string' ? cur.className : '')
        .trim().split(/\s+/)
        .filter((c) => c && c !== 'z' && !/^count_\d+$/.test(c))
        .slice(0, 2);
      if (cls.length) part += '.' + cls.map((c) => CSS.escape(c)).join('.');
      parts.unshift(part);
      const sel = parts.join(' > ');
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch (e) { /* ignore */ }
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ');
  }

  function enterPickMode() {
    if (!document.body) return;

    // 上一次没选完就再点，先清掉旧状态
    if (pickCleanup) {
      try { pickCleanup(); } catch (e) { /* ignore */ }
      pickCleanup = null;
    }
    picking = true;

    const tip = document.createElement('div');
    tip.id = '__lumen_pick_tip__';
    tip.textContent = '点击正文区域 · Esc 取消';
    tip.style.cssText = 'position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:2147483647;' +
      'background:rgba(17,20,28,.92);color:#fff;font:13px/1.6 system-ui,sans-serif;padding:8px 18px;' +
      'border-radius:999px;pointer-events:none;box-shadow:0 8px 24px rgba(0,0,0,.28)';

    const box = document.createElement('div');
    box.id = '__lumen_pick_box__';
    box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #3b63f5;' +
      'background:rgba(59,99,245,.14);border-radius:4px;display:none';

    document.body.appendChild(tip);
    document.body.appendChild(box);

    // 60 秒没动手就自动退出，避免一直占着页面点击
    const autoTimer = setTimeout(() => {
      cleanup();
      toast('已自动退出选取模式');
    }, 60000);

    let target = null;

    function onMove(e) {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el === tip || el === box) return;
      if (el.closest('#__lumen_float__') || el.closest('#__lumen_highlight__')) return;
      target = el;
      const r = el.getBoundingClientRect();
      box.style.display = 'block';
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      box.style.width = r.width + 'px';
      box.style.height = r.height + 'px';
    }

    function onClick(e) {
      e.preventDefault();
      e.stopPropagation();
      if (!target) return;
      const selector = cssPath(target);
      cleanup();
      try {
        chrome.runtime.sendMessage({ target: 'bg', type: 'SET_SELECTOR', selector, url: location.href }).catch(() => {});
      } catch (err) { /* ignore */ }
    }

    function onKey(e) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      cleanup();
      try {
        chrome.runtime.sendMessage({ target: 'bg', type: 'SET_SELECTOR', cancelled: true }).catch(() => {});
      } catch (err) { /* ignore */ }
    }

    function cleanup() {
      picking = false;
      pickCleanup = null;
      clearTimeout(autoTimer);
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      tip.remove();
      box.remove();
    }

    pickCleanup = cleanup;

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);

    toast('点击正文区域即可指定 · Esc 取消');
  }

  function toast(text, ms) {
    try {
      const t = document.createElement('div');
      t.textContent = text;
      t.style.cssText = 'position:fixed;left:50%;bottom:120px;transform:translateX(-50%);z-index:2147483647;' +
        'background:rgba(17,20,28,.92);color:#fff;font:13px/1.6 system-ui,sans-serif;padding:8px 18px;' +
        'border-radius:999px;pointer-events:none;box-shadow:0 8px 24px rgba(0,0,0,.28);max-width:70vw;' +
        'white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      document.body.appendChild(t);
      setTimeout(() => t.remove(), ms || 2400);
    } catch (e) { /* ignore */ }
  }

  /* ---------- 页面悬浮按钮 ---------- */

  function setFloatState(playing) {
    if (!floatBtn) return;
    const root = floatBtn.getRootNode();
    const play = root.querySelector('.i-play');
    const pause = root.querySelector('.i-pause');
    if (play) play.classList.toggle('hidden', !!playing);
    if (pause) pause.classList.toggle('hidden', !playing);
  }

  function ensureFloat(show) {
    if (!show) {
      if (floatHost && floatHost.isConnected) floatHost.remove();
      floatHost = null;
      floatBtn = null;
      return;
    }
    if (floatHost && floatHost.isConnected) return;

    floatHost = document.createElement('div');
    floatHost.id = '__lumen_float__';
    floatHost.style.cssText = 'position:fixed;right:22px;bottom:26px;z-index:2147483646;';
    const sr = floatHost.attachShadow({ mode: 'open' });
    sr.innerHTML = [
      '<style>',
      ':host{all:initial}',
      '.gourd{display:flex;flex-direction:column;align-items:center;touch-action:none;user-select:none;',
      'font-family:system-ui,sans-serif}',
      '.mini{width:34px;height:34px;border-radius:50%;border:none;cursor:pointer;background:#eef2ff;',
      'color:#3b63f5;display:grid;place-items:center;box-shadow:0 3px 10px rgba(16,24,40,.22);',
      'margin-bottom:-7px;position:relative;z-index:3;transition:transform .15s,background .15s;padding:0}',
      '.mini:hover{transform:scale(1.08);background:#fff}',
      '.mini:active{transform:scale(.9)}',
      '.mini.refresh{width:40px;height:40px;background:#fff;z-index:2;margin-bottom:-9px}',
      '.btn{width:52px;height:52px;border-radius:50%;border:none;cursor:pointer;',
      'background:linear-gradient(140deg,#4b76ff,#8f5cf6);color:#fff;display:grid;place-items:center;',
      'box-shadow:0 8px 22px rgba(58,90,220,.38);position:relative;z-index:1;',
      'transition:transform .15s;padding:0}',
      '.btn:hover{transform:scale(1.05)}',
      '.btn:active{transform:scale(.92)}',
      '.mini svg{width:16px;height:16px;display:block}',
      '.mini.refresh svg{width:18px;height:18px}',
      '.btn svg{width:22px;height:22px;fill:#fff;display:block}',
      '.hidden{display:none !important}',
      '.spin svg{animation:lumenSpin .8s linear}',
      '@keyframes lumenSpin{to{transform:rotate(360deg)}}',
      '</style>',
      '<div class="gourd">',
      '<button class="mini pick" title="手动指定正文区域">',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" ',
      'stroke-linecap="round" stroke-linejoin="round">',
      '<path d="M4 8.5V6.5A2.5 2.5 0 0 1 6.5 4h2"/>',
      '<path d="M15.5 4h2A2.5 2.5 0 0 1 20 6.5v2"/>',
      '<path d="M20 15.5v2a2.5 2.5 0 0 1-2.5 2.5h-2"/>',
      '<path d="M8.5 20h-2A2.5 2.5 0 0 1 4 17.5v-2"/>',
      '<circle cx="12" cy="12" r="2.2"/>',
      '</svg>',
      '</button>',
      '<button class="mini refresh" title="重新提取当前页面">',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" ',
      'stroke-linecap="round" stroke-linejoin="round">',
      '<path d="M4.6 12a7.4 7.4 0 0 1 12.6-5.3l2.4 2.4"/>',
      '<path d="M19.9 4.5v5.1h-5.1"/>',
      '<path d="M19.4 12a7.4 7.4 0 0 1-12.6 5.3L4.4 14.9"/>',
      '<path d="M4.1 19.5v-5.1h5.1"/>',
      '</svg>',
      '</button>',
      '<button class="btn" title="播放 / 暂停">',
      '<svg class="i-play" viewBox="0 0 24 24"><path d="M9 5.4v13.2L19.6 12z"/></svg>',
      '<svg class="i-pause hidden" viewBox="0 0 24 24">',
      '<rect x="7.6" y="5" width="3.5" height="14" rx="1.5"/>',
      '<rect x="12.9" y="5" width="3.5" height="14" rx="1.5"/></svg>',
      '</button>',
      '</div>'
    ].join('');

    (document.body || document.documentElement).appendChild(floatHost);

    const gourd = sr.querySelector('.gourd');
    const pickBtn = sr.querySelector('.mini.pick');
    const refreshBtn = sr.querySelector('.mini.refresh');
    floatBtn = sr.querySelector('.btn');

    /* ---- 拖动：用 document 级监听，避免 pointer capture 吞掉按钮的 click ---- */
    let dragging = false;
    let sx = 0, sy = 0, ox = 0, oy = 0;

    function onMove(e) {
      if (!dragging) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (!floatMoved && Math.abs(dx) + Math.abs(dy) < 6) return;
      floatMoved = true;
      const w = 56;
      const h = 118;
      const x = Math.min(Math.max(4, ox + dx), window.innerWidth - w);
      const y = Math.min(Math.max(4, oy + dy), window.innerHeight - h);
      floatHost.style.right = 'auto';
      floatHost.style.bottom = 'auto';
      floatHost.style.left = x + 'px';
      floatHost.style.top = y + 'px';
    }

    function onUp() {
      if (!dragging) return;
      dragging = false;
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      if (floatMoved) setTimeout(() => { floatMoved = false; }, 0);
    }

    gourd.addEventListener('pointerdown', (e) => {
      dragging = true;
      floatMoved = false;
      sx = e.clientX;
      sy = e.clientY;
      const r = floatHost.getBoundingClientRect();
      ox = r.left;
      oy = r.top;
      document.addEventListener('pointermove', onMove, true);
      document.addEventListener('pointerup', onUp, true);
    });

    if (pickBtn) {
      pickBtn.addEventListener('click', () => {
        if (floatMoved) return;
        try {
          chrome.runtime.sendMessage({ target: 'bg', type: 'PICK_REGION' })
            .then((r) => { if (!r || !r.ok) toast((r && r.error) || '无法进入选取模式'); })
            .catch(() => toast('扩展后台无响应，刷新页面后重试'));
        } catch (e) {
          toast('扩展后台无响应，刷新页面后重试');
        }
      });
    }

    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        if (floatMoved) return;
        refreshBtn.classList.add('spin');
        setTimeout(() => refreshBtn.classList.remove('spin'), 800);
        try {
          chrome.runtime.sendMessage({ target: 'bg', type: 'PREPARE' }).catch(() => {});
        } catch (e) { /* ignore */ }
      });
    }

    floatBtn.addEventListener('click', () => {
      if (floatMoved) return;
      try {
        chrome.runtime.sendMessage({ target: 'bg', type: 'TOGGLE' }).catch(() => {});
      } catch (e) { /* ignore */ }
    });
  }

  /* ---------- 状态拉取 ---------- */

  async function pullPlayerState() {
    try {
      const r = await chrome.runtime.sendMessage({ target: 'bg', type: 'GET_PLAYER' });
      if (r && r.ok) {
        ensureFloat(!!r.showFloat);
        setFloatState(!!r.playing);
      }
    } catch (e) { /* ignore */ }
  }

  /* ---------- 消息 ---------- */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.target !== 'content') return;

    switch (msg.type) {
      case 'EXTRACT':
        sendResponse(extract(msg.force === 'full', msg.selector || ''));
        break;
      case 'PICK_MODE':
        enterPickMode();
        sendResponse({ ok: true });
        break;
      case 'HIGHLIGHT':
        highlight(msg.index);
        sendResponse({ ok: true });
        break;
      case 'CLEAR_HIGHLIGHT':
        clearHighlight();
        sendResponse({ ok: true });
        break;
      case 'PLAYER':
        ensureFloat(!!msg.showFloat);
        setFloatState(!!msg.playing);
        sendResponse({ ok: true });
        break;
      case 'GET_SELECTION': {
        const sel = window.getSelection ? window.getSelection().toString() : '';
        sendResponse({ text: clean(sel) });
        break;
      }
      case 'PING':
        sendResponse({ ok: true });
        break;
      default:
        sendResponse({ ok: false });
    }
    return true;
  });

  // 告知后台本页 content 已就绪（页面刷新后清掉旧队列，避免播到上一个页面的内容）
  try {
    chrome.runtime.sendMessage({ target: 'bg', type: 'CONTENT_READY', url: location.href }).catch(() => {});
  } catch (e) { /* ignore */ }

  pullPlayerState();
})();
