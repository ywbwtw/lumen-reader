import fs from 'node:fs';
import { secMsGec, TOKEN } from './gec-v2.mjs';

const VER = '2-143.0.3650.75';
function stamp(){const d=new Date();const D=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'],M=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];const p=n=>String(n).padStart(2,'0');return `${D[d.getUTCDay()]} ${M[d.getUTCMonth()]} ${p(d.getUTCDate())} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;}

function synth({ text, voice='zh-CN-XiaoxiaoNeural', rate=0, pitch=0, style='', withHeaders=false }) {
  const g = secMsGec();
  const cid = crypto.randomUUID().replace(/-/g, '');
  const url = `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TOKEN}&Sec-MS-GEC=${g}&Sec-MS-GEC-Version=${VER}&ConnectionId=${cid}`;
  const inner = `<prosody rate="${rate>0?'+':''}${rate}%" pitch="${pitch>0?'+':''}${pitch}%">${text}</prosody>`;
  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="http://www.w3.org/2001/mstts" xml:lang="zh-CN"><voice name="${voice}">${style?`<mstts:express-as style="${style}" styledegree="1.0">${inner}</mstts:express-as>`:inner}</voice></speak>`;

  return new Promise((resolve, reject) => {
    const opts = withHeaders ? { headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      'Pragma':'no-cache','Cache-Control':'no-cache',
      'Origin':'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold'
    }} : undefined;
    const ws = new WebSocket(url, opts);
    ws.binaryType = 'arraybuffer';
    const chunks = [];
    let done = false;
    const timer = setTimeout(() => fail(new Error('timeout')), 20000);
    function fail(e){ if(done) return; done=true; clearTimeout(timer); try{ws.close();}catch{}; reject(e); }
    ws.addEventListener('open', () => {
      ws.send(`X-Timestamp:${stamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`);
      ws.send(`X-RequestId:${cid}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${stamp()}\r\nPath:ssml\r\n\r\n${ssml}`);
    });
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') {
        if (ev.data.includes('turn.end')) {
          if (done) return; done = true; clearTimeout(timer);
          try{ws.close();}catch{}
          if (!chunks.length) return reject(new Error('no audio'));
          resolve(Buffer.concat(chunks));
        }
        return;
      }
      const b = new Uint8Array(ev.data);
      if (b.length <= 2) return;
      const hl = (b[0] << 8) | b[1];
      const p = b.subarray(2 + hl);
      if (p.length) chunks.push(Buffer.from(p));
    });
    ws.addEventListener('error', (e) => fail(new Error('ws error ' + (e.message||''))));
    ws.addEventListener('close', () => { if (!done && chunks.length) { done=true; clearTimeout(timer); resolve(Buffer.concat(chunks)); } });
  });
}

const text = '第一章，雨夜。她推开门，风灌进来，吹得桌上的纸页翻了三下。';
for (const [name, opt] of [
  ['默认 X2 无自定义头', { text }],
  ['带 UA 头', { text, withHeaders: true }],
  ['语速+30 音调+10', { text, rate: 30, pitch: 10 }],
  ['风格 newscast', { text, style: 'newscast' }],
]) {
  try {
    const buf = await synth(opt);
    const ok = buf[0] === 0x49 || buf[0] === 0xFF || buf[0] === 0x49;
    const file = `out-${name.replace(/[^\w]/g,'_')}.mp3`;
    fs.writeFileSync(file, buf);
    console.log(`${name}: ${buf.length} bytes -> ${file} ${ok?'':'(首字节 '+buf[0]+')'}`);
  } catch (e) {
    console.log(`${name}: FAIL ${e.message}`);
  }
}
