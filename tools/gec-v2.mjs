// Sec-MS-GEC v2 算法（移植自 rany2/edge-tts src/edge_tts/drm.py）
// 用于 Edge 在线语音合成，2026-10 起 v1 令牌已被微软拒绝

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';

const SHA_INITIAL = [0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19];
const SHA_STATE = [0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A, 0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2];

const SHA_ROUND = [
  0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
  0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
  0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
  0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
  0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
  0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
  0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
  0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2
];

const SHA_ADJUSTMENT = 0xC9DC06A7;
const SIGMA0_ADJ = 0x059C0B80;
const SIGMA1_ADJ = 0x000B92C0;

const SHA_SCHEDULE = [
  0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA, 0xA622EE8C, 0xD1DD9491, 0xC0DD25A0,
  0xF9E70AB6, 0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33, 0xD258B060, 0x72766564
];

const CS64_COEF = [
  [0xE82E91B1, 0xB32700D0], [0x44DE24C6, 0x88DFF51D], [0x3BEB65BC, 0x29514038],
  [0xC89C5933, 0xB328CBDF], [0x8D1EC211, 0xD405B4D5], [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6], [0xF0A5B9D5, 0x82B2C1FB], [0x06064CF3, 0xFA51A3DA],
  [0xDA79FA60, 0x207CC464], [0xBED20560, 0x3C3C74F3], [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1], [0xCB49E3C6, 0xC5626167]
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJ0 = 0xF2F90B1A;
const CS64_ADJ1 = 0x0B1A0000;

const MASK = 0xFFFFFFFF;

function rotl16(v) { return ((v << 16) | (v >>> 16)) >>> 0; }
function rotr(v, n) { return ((v >>> n) | (v << (32 - n))) >>> 0; }

function sigma0(v) {
  return ((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3)) >>> 0;
}
function sigma1(v) {
  return ((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10)) >>> 0;
}

function expandSchedule(words, firstWord) {
  for (let index = firstWord; index < 64; index++) {
    const x = words[index - 2];
    const y = words[index - 15];
    const s1 = ((x >>> 17) ^ (x << 15) ^ (x >>> 19) ^ (x << 13) ^ (x >>> 10)) >>> 0;
    const s0 = ((y >>> 7) ^ (y << 25) ^ (y >>> 18) ^ (y << 14) ^ (y >>> 3)) >>> 0;
    words.push((s1 + words[index - 7] + s0 + words[index - 16]) >>> 0);
  }
}

function sha256Rounds(state, words, firstRound) {
  let a = state[0], b = state[1], c = state[2], d = state[3];
  let e = state[4], f = state[5], g = state[6], h = state[7];

  for (let i = firstRound; i < 64; i++) {
    const k = (firstRound === 14 && i === 14) ? SHA_ADJUSTMENT : SHA_ROUND[i];
    const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const t1 = (h + s1 + ch + k + words[i]) >>> 0;
    const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const t2 = (s0 + maj) >>> 0;

    h = g; g = f; f = e; e = (d + t1) >>> 0;
    d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

function sha256Init(data) {
  const words = new Array(14).fill(0);
  words.push((data[0] << 16) | (data[1] << 8) | data[2]);
  words.push(((data[3] << 24) | (data[4] << 16) | (data[5] << 8) | data[6]) >>> 0);

  for (let index = 16; index < 30; index++) {
    let value = SHA_SCHEDULE[index - 16];
    if (index - 2 >= 14) {
      value += (index === 16) ? (sigma1(words[index - 2]) ^ SIGMA1_ADJ) : sigma1(words[index - 2]);
    }
    if (index - 7 >= 14) value += words[index - 7];
    if (index - 15 >= 14) {
      value += (index === 29) ? (sigma0(words[index - 15]) ^ SIGMA0_ADJ) : sigma0(words[index - 15]);
    }
    words.push(value >>> 0);
  }

  words.push((sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA_ADJUSTMENT - SHA_ROUND[14]) >>> 0);

  expandSchedule(words, 31);
  const working = sha256Rounds(SHA_STATE, words, 14);
  return SHA_INITIAL.map((v, i) => (v + working[i]) >>> 0);
}

function sha256Digest(data) {
  if (data.length < 7) throw new Error('salt too short');
  const length = 57 + data.length;
  const padLen = ((55 - length) % 64 + 64) % 64;

  const tail = data.slice(7);
  const padded = new Uint8Array(tail.length + 1 + padLen + 8);
  padded.set(tail, 0);
  padded[tail.length] = 0x80;

  let bits = BigInt(length) * 8n;
  for (let i = 7; i >= 0; i--) {
    padded[padded.length - 8 + i] = Number(bits & 0xFFn);
    bits >>= 8n;
  }

  let state = sha256Init(data.slice(0, 7));
  for (let off = 0; off < padded.length; off += 64) {
    const words = [];
    for (let i = 0; i < 16; i++) {
      const p = off + i * 4;
      words.push(((padded[p] << 24) | (padded[p + 1] << 16) | (padded[p + 2] << 8) | padded[p + 3]) >>> 0);
    }
    expandSchedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((v, i) => (v + working[i]) >>> 0);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (state[i] >>> 24) & 0xFF;
    out[i * 4 + 1] = (state[i] >>> 16) & 0xFF;
    out[i * 4 + 2] = (state[i] >>> 8) & 0xFF;
    out[i * 4 + 3] = state[i] & 0xFF;
  }
  return out;
}

function wordsLe4Even(data) {
  const padded = new Uint8Array(Math.ceil(data.length / 4) * 4);
  padded.set(data);
  const words = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push((padded[i] | (padded[i + 1] << 8) | (padded[i + 2] << 16) | (padded[i + 3] << 24)) >>> 0);
  }
  if (words.length % 2) words.push(0);
  return words;
}

function cs64Digest(data, digest) {
  const keyA = (((digest[0] | (digest[1] << 8) | (digest[2] << 16) | (digest[3] << 24)) >>> 0) | 1) >>> 0;
  const keyB = (((digest[4] | (digest[5] << 8) | (digest[6] << 16) | (digest[7] << 24)) >>> 0) | 1) >>> 0;

  const factors = [Math.imul(keyA, CS64_FACTOR) >>> 0, Math.imul(keyB, CS64_FACTOR) >>> 0];

  const terms = [];
  const offsets = [];
  for (let i = 0; i < CS64_COEF.length; i++) {
    terms.push(Math.imul(CS64_COEF[i][0], factors[i % 2]) >>> 0);
    offsets.push(CS64_COEF[i][1]);
  }

  const buf = new Uint8Array(data.length + 1);
  buf[0] = 0;
  buf.set(data, 1);
  const words = wordsLe4Even(buf);

  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    let term = Math.imul(word, index % 2 === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(rotl16(word), index % 2 === 0 ? 0xEF0569FB : 0xC31713DB) >>> 0;
    if (index === 0) {
      term = (term + Math.imul(CS64_ADJ0, factors[0])) >>> 0;
      offset = (offset + CS64_ADJ1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }

  let swapAcc = 0, swapLast = 0, state = 0, acc = 0;

  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index];
    const y = terms[index + 1];

    let t = rotl16((offsets[index] + x) >>> 0);
    let q = Math.imul(t, 0x76F50F34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(rotl16(q), 0xC3EFEA97) + q) >>> 0)) >>> 0;

    t = rotl16((offsets[index + 1] + y) >>> 0);
    q = Math.imul(t, 0x1881CE3C) >>> 0;
    swapLast = ((Math.imul(rotl16(q), 0x35BD1EC9) + q) >>> 0);

    swapAcc = (swapAcc + swapLast) >>> 0;

    state = ((Math.imul(state, keyA) + x) >>> 0);
    state = Math.imul(rotl16(state), 0xCF98B111) >>> 0;
    state = Math.imul(rotl16(state), 0x87085B9F) >>> 0;
    state = Math.imul(rotl16(state), 0x12CEB96D) >>> 0;
    state = Math.imul(rotl16(state), 0x257E1D83) >>> 0;
    acc = (acc + state) >>> 0;

    t = ((Math.imul(state, keyB) + y) >>> 0);
    t = Math.imul(rotl16(t), 0xA27416F5) >>> 0;
    t = Math.imul(rotl16(t), 0xD38396FF) >>> 0;
    state = Math.imul(rotl16(Math.imul(rotl16(t), 0x7C932B89) >>> 0), 0xBFA49F69) >>> 0;
    acc = (acc + state) >>> 0;
  }

  return [((swapLast ^ state) >>> 0), ((swapAcc ^ acc) >>> 0)];
}

function hex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function hexLE32(x) {
  return [x & 0xFF, (x >>> 8) & 0xFF, (x >>> 16) & 0xFF, (x >>> 24) & 0xFF]
    .map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

export function secMsGec(unixTimestamp) {
  let ticks = (unixTimestamp === undefined) ? (Date.now() / 1000) : Number(unixTimestamp);
  ticks += 11644473600;
  ticks -= ticks % 300;
  ticks *= 1e7;

  const saltStr = ticks.toFixed(0) + TOKEN;
  const data = new TextEncoder().encode(saltStr);

  const digest = sha256Digest(data);
  const cs = cs64Digest(data, digest);
  return `${hexLE32(cs[0])}${hexLE32(cs[1])}-${hex(digest)}`;
}

export { TOKEN };

if (process.argv[1] && process.argv[1].endsWith('gec-v2.mjs')) {
  console.log('now   :', secMsGec());
  console.log('fixed :', secMsGec(1755000000));
  console.log('fixed2:', secMsGec(1755000300));
}
