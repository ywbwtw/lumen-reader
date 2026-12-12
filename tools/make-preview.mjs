import fs from 'node:fs';

let html = fs.readFileSync('src/sidepanel.html', 'utf8');

html = html.replace(
  '<link rel="stylesheet" href="sidepanel.css">',
  '<link rel="stylesheet" href="../src/sidepanel.css">\n<style>html{height:100%}body{height:100%;overflow:hidden;width:360px;margin:0 auto;box-shadow:0 0 0 1px #ddd}</style>'
);

const mock = `
<script>
  const VOICES = [
    ['zh-CN-XiaoxiaoNeural','Female'],['zh-CN-YunxiNeural','Male'],['zh-CN-YunyangNeural','Male'],
    ['zh-CN-XiaoyiNeural','Female'],['zh-CN-YunjianNeural','Male'],['zh-CN-XiaochenNeural','Female'],
    ['zh-CN-YunxiaNeural','Male'],['zh-CN-XiaohanNeural','Female'],['zh-CN-YunfengNeural','Male'],
    ['zh-CN-XiaomengNeural','Female'],['zh-CN-YunzeNeural','Male'],['zh-CN-XiaoxuanNeural','Female'],
    ['zh-CN-XiaoruiNeural','Female'],['zh-CN-YunyeNeural','Male'],['zh-CN-XiaomoNeural','Female'],
    ['zh-TW-HsiaoChenNeural','Female'],['zh-HK-HiuGaaiNeural','Female'],['en-US-JennyNeural','Female'],
    ['en-US-GuyNeural','Male'],['ja-JP-NanamiNeural','Female']
  ].map((p) => ({ ShortName: p[0], Locale: p[0].split('-').slice(0,2).join('-'), Gender: p[1], VoiceTag: { ContentCategories: ['News'] } }));

  const state = {
    title: '夜的命名术 · 第三章 雨夜来客',
    url: 'https://example.com/book/3',
    total: 48, chars: 12480, index: 12,
    playing: true, paused: false, mode: 'container', error: '', done: false,
    settings: {
      engine: 'edge', azureKey: '', azureRegion: '',
      voice: { edge: 'zh-CN-XiaoxiaoNeural', azure: '' },
      rate: 1.15, pitch: 0, style: '', locale: 'zh-CN', gender: 'all',
      favorites: { edge: ['zh-CN-XiaoxiaoNeural', 'zh-CN-YunxiNeural'], azure: [] },
      highlight: true, favFirst: true, forceFull: false
    }
  };

  const api = {
    runtime: {
      sendMessage: async (msg) => {
        if (msg && msg.type === 'SET_SETTINGS') {
          const p = msg.patch || {};
          for (const k of Object.keys(p)) {
            if (k === 'voice' || k === 'favorites') Object.assign(state.settings[k], p[k]);
            else state.settings[k] = p[k];
          }
        }
        return { ok: true, state: JSON.parse(JSON.stringify(state)) };
      },
      onMessage: { addListener: () => {} }
    },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } }
  };

  try { Object.defineProperty(window, 'chrome', { value: api, configurable: true, writable: true }); }
  catch (e) { try { Object.assign(window.chrome, api); } catch (e2) {} }

  const realFetch = window.fetch;
  window.fetch = async (url, opts) => {
    if (String(url).indexOf('voices/list') !== -1) {
      return { ok: true, status: 200, json: async () => VOICES };
    }
    return realFetch(url, opts);
  };
</script>`;

html = html.replace('<script src="gec.js"></script>', '<script src="../src/gec.js"></script>');
html = html.replace('<script src="sidepanel.js"></script>', mock + '\n<script src="../src/sidepanel.js"></script>');

fs.writeFileSync('preview/preview.html', html);
console.log('preview generated', html.length);
