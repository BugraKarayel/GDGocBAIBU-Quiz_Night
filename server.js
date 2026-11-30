const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data', 'quizzes.json');

const HOST_PASSWORD = process.env.HOST_PASSWORD || '';
const MAX_PLAYERS = parseInt(process.env.MAX_PLAYERS, 10) || 500;
const MAX_CONN_PER_IP = parseInt(process.env.MAX_CONN_PER_IP, 10) || 600;
// per-IP join cap is high by default: a whole classroom can share one NAT address; per-socket cap is 10/10s
const JOIN_MAX_PER_IP = parseInt(process.env.JOIN_MAX_PER_IP, 10) || 600;
const MAX_GAMES = 50, MAX_GAMES_PER_IP = 3;
const MAX_QUIZZES = parseInt(process.env.MAX_QUIZZES, 10) || 30;
// number of reverse proxies in front of the app (Render = 1). 0 = direct connection, X-Forwarded-For is ignored.
const TRUST_PROXY = process.env.TRUST_PROXY !== undefined ? Math.max(0, parseInt(process.env.TRUST_PROXY, 10) || 0) : (process.env.RENDER ? 1 : 0);
const HOST_GRACE_MS = 60000; // host may reconnect within this window without ending the game
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const HOST_HASH = HOST_PASSWORD ? sha(HOST_PASSWORD) : null;
if (!HOST_PASSWORD) console.warn('UYARI: HOST_PASSWORD tanımlı değil; host yalnızca localhost üzerinden erişebilir.');

const app = express();
app.set('trust proxy', TRUST_PROXY);
const server = http.createServer(app);
// reject cross-site WebSocket/polling requests: a foreign page must not talk to the host API (e.g. ws://localhost)
function originOk(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true; // non-browser clients carry no ambient browser context to abuse
  try { return new URL(origin).host === String(req.headers.host || ''); } catch (e) { return false; }
}
const io = new Server(server, {
  allowRequest: (req, cb) => cb(null, originOk(req)),
  pingInterval: 20000,
  pingTimeout: 25000,
  maxHttpBufferSize: 2e6, // images are uploaded one per host-only event (quiz:image), so packets stay small
  perMessageDeflate: false,
});

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// ---------- helpers: client ip, local check, rate limits ----------
// client-supplied X-Forwarded-For entries are not trusted: use the entry our own proxy appended (counted from the right)
function clientIp(req) {
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!TRUST_PROXY) return remote;
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (!xff) return remote;
  const list = String(xff).split(',').map(x => x.trim()).filter(Boolean);
  return list[list.length - TRUST_PROXY] || list[0] || remote;
}
function isLocalReq(req) {
  if (req.headers && (req.headers['x-forwarded-for'] || req.headers['forwarded'])) return false;
  const a = (req.socket && req.socket.remoteAddress) || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
const buckets = new Map(); // key -> timestamps
function hit(key, max, windowMs, peekOnly) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter(t => now - t < windowMs);
  const ok = arr.length < max;
  if (!peekOnly) arr.push(now);
  buckets.set(key, arr);
  return ok;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of buckets) { if (!arr.length || now - arr[arr.length - 1] > 120000) buckets.delete(k); }
}, 60000).unref();
const connPerIp = new Map();

app.use(express.static(path.join(__dirname, 'public')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
const imgBuf = new WeakMap(); // question object -> { type, buf }
app.get('/img/:pin/:q', (req, res) => {
  if (!hit('img:' + clientIp(req), 1200, 10000)) return res.status(429).end();
  const game = games.get(String(req.params.pin));
  const qi = /^\d{1,3}$/.test(req.params.q) ? parseInt(req.params.q, 10) : -1;
  if (!game || qi < 0 || qi > game.qIndex) return res.status(404).end();
  const q = game.quiz.questions[qi];
  if (!q || !q.image) return res.status(404).end();
  let d = imgBuf.get(q);
  if (!d) {
    const m = /^data:(image\/[a-z]+);base64,(.*)$/.exec(q.image);
    d = { type: m[1], buf: Buffer.from(m[2], 'base64') };
    imgBuf.set(q, d);
  }
  res.setHeader('Content-Type', d.type);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('Content-Length', d.buf.length);
  res.end(d.buf);
});
const audBuf = new WeakMap(); // question object -> { type, buf }
const AUD_RE = /^data:audio\/(mpeg|mp3|ogg|wav|x-wav|wave|mp4|x-m4a|aac|webm);base64,([A-Za-z0-9+/]+=*)$/;
const AUD_TYPE = { mpeg: 'audio/mpeg', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', 'x-wav': 'audio/wav', wave: 'audio/wav', mp4: 'audio/mp4', 'x-m4a': 'audio/mp4', aac: 'audio/aac', webm: 'audio/webm' };
function audioMagicOk(buf) {
  if (buf.length < 12) return false;
  const a = buf.toString('latin1', 0, 4);
  if (a === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return true;
  if (a === 'OggS') return true;
  if (buf.toString('latin1', 4, 8) === 'ftyp') return true;
  if (a.startsWith('ID3')) return true;
  if (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0) return true; // mp3 / adts frame sync
  if (buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3) return true; // webm / matroska
  return false;
}
app.get('/audio/:pin/:q', (req, res) => {
  if (!hit('aud:' + clientIp(req), 1200, 10000)) return res.status(429).end();
  const game = games.get(String(req.params.pin));
  const qi = /^\d{1,3}$/.test(req.params.q) ? parseInt(req.params.q, 10) : -1;
  if (!game || qi < 0 || qi > game.qIndex) return res.status(404).end();
  const q = game.quiz.questions[qi];
  if (!q || !q.audio) return res.status(404).end();
  if (!q.playOnPlayers) {
    const k = typeof req.query.k === 'string' ? req.query.k : '';
    if (k.length !== game.hostKey.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(game.hostKey))) return res.status(403).end();
  }
  let d = audBuf.get(q);
  if (!d) {
    const m = AUD_RE.exec(q.audio);
    if (!m) return res.status(404).end();
    d = { type: AUD_TYPE[m[1]], buf: Buffer.from(m[2], 'base64') };
    audBuf.set(q, d);
  }
  const len = d.buf.length;
  res.setHeader('Content-Type', d.type);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  const rg = req.headers.range;
  if (rg) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rg).trim());
    let start, end;
    if (m && (m[1] || m[2])) {
      if (!m[1]) { start = Math.max(0, len - parseInt(m[2], 10)); end = len - 1; }
      else { start = parseInt(m[1], 10); end = m[2] ? Math.min(parseInt(m[2], 10), len - 1) : len - 1; }
    }
    if (start === undefined || start >= len || start > end) { res.setHeader('Content-Range', 'bytes */' + len); return res.status(416).end(); }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${len}`);
    res.setHeader('Content-Length', end - start + 1);
    return res.end(d.buf.subarray(start, end + 1));
  }
  res.setHeader('Content-Length', len);
  res.end(d.buf);
});
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/api/info', (req, res) => {
  if (!isLocalReq(req)) return res.status(404).end();
  res.json({ ips: lanIps(), port: PORT });
});

// ---------- Quiz storage ----------
const IMG_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/;
const MAX_IMG_LEN = 1.4 * 1024 * 1024; // data URL chars per image
const MAX_AUD_LEN = 4.2 * 1024 * 1024; // data URL chars per audio (~3 MB binary)
const MAX_QUIZ_BYTES = 40 * 1024 * 1024; // total media (images + audio) per quiz
let quizCache = null;
let storeBroken = false; // data file exists but could not be read/parsed: never overwrite it
function loadQuizzes() {
  if (quizCache) return quizCache;
  let raw;
  try { raw = fs.readFileSync(DATA_FILE, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return (quizCache = []);
    console.error('HATA: quiz dosyası okunamadı, kayıt devre dışı:', e.message);
    storeBroken = true; return (quizCache = []);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('liste değil');
    quizCache = parsed;
  } catch (e) {
    const bad = DATA_FILE + '.corrupt';
    try { fs.copyFileSync(DATA_FILE, bad); } catch (_) {}
    console.error(`HATA: ${DATA_FILE} bozuk (${e.message}). Yedek: ${bad}. Dosya düzeltilene kadar kayıt devre dışı.`);
    storeBroken = true; quizCache = [];
  }
  return quizCache;
}
// async, serialized writes so a large save does not block the event loop for running games
let saveChain = Promise.resolve();
function saveQuizzes(list) {
  if (storeBroken) return Promise.reject(new Error('store broken'));
  const job = saveChain.then(async () => {
    await fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(list), 'utf8');
    try { await fs.promises.copyFile(DATA_FILE, DATA_FILE + '.bak'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    await fs.promises.rename(tmp, DATA_FILE);
    quizCache = list;
  });
  saveChain = job.catch(() => {});
  return job;
}
function quizSummary(q) {
  return { id: q.id, title: q.title, count: q.questions.length, images: q.questions.filter(x => x.image).length, audios: q.questions.filter(x => x.audio).length };
}
function sanitizeQuiz(q) {
  if (!q || typeof q !== 'object') return null;
  const title = String(q.title || '').trim().slice(0, 80);
  if (!title || !Array.isArray(q.questions) || q.questions.length === 0 || q.questions.length > 100) return null;
  const questions = [];
  let total = 0;
  for (const x of q.questions) {
    if (!x || typeof x !== 'object') return null;
    const text = String(x.text || '').trim().slice(0, 200);
    const options = (Array.isArray(x.options) ? x.options : []).map(o => String(o || '').trim().slice(0, 100)).filter(Boolean);
    if (!text || options.length < 2 || options.length > 4) return null;
    const correct = Number(x.correct);
    if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) return null;
    const time = Math.min(120, Math.max(5, parseInt(x.time, 10) || 20));
    let points = x.points === undefined || x.points === null || x.points === '' ? 1000 : Number(x.points);
    if (!Number.isFinite(points)) points = 1000;
    points = Math.min(100000, Math.max(0, Math.round(points)));
    const item = { text, options, correct, time, points };
    if (typeof x.image === 'string' && x.image.length <= MAX_IMG_LEN && IMG_RE.test(x.image)) {
      total += x.image.length;
      if (total > MAX_QUIZ_BYTES) return null;
      item.image = x.image;
    }
    if (typeof x.audio === 'string' && x.audio.length <= MAX_AUD_LEN && AUD_RE.test(x.audio)) {
      total += x.audio.length;
      if (total > MAX_QUIZ_BYTES) return null;
      item.audio = x.audio;
      item.playOnPlayers = x.playOnPlayers === true;
    }
    questions.push(item);
  }
  const id = typeof q.id === 'string' && /^[\w-]{1,64}$/.test(q.id) ? q.id : crypto.randomUUID();
  return { id, title, questions };
}

// ---------- Games (in-memory, single process) ----------
const games = new Map(); // pin -> game

function newPin() {
  let pin;
  do { pin = String(Math.floor(100000 + Math.random() * 900000)); } while (games.has(pin));
  return pin;
}
const keyOf = (name) => name.toLocaleLowerCase('tr');
const room = (g) => 'game:' + g.pin;
const proom = (g) => 'players:' + g.pin;

function ranking(game) {
  return [...game.players.values()]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'tr'))
    .map((p, i) => ({ key: p.key, name: p.name, score: p.score, rank: i + 1 }));
}
function connectedCount(game) {
  let n = 0;
  for (const p of game.players.values()) if (p.connected) n++;
  return n;
}
// answers from players still connected (a player who answered and then dropped must not end the question early)
function answeredConnected(game) {
  let n = 0;
  for (const key of game.answers.keys()) { const p = game.players.get(key); if (p && p.connected) n++; }
  return n;
}
function maybeEndQuestion(game) {
  if (game.state !== 'question') return;
  const total = connectedCount(game);
  if (total > 0 && answeredConnected(game) >= total) endQuestion(game);
  else queueProgress(game);
}

// debounced host updates (lobby diffs, answer counts)
function queueLobby(game, added, removed) {
  if (added) game.pAdd.push(added);
  if (removed) game.pDel.push(removed);
  if (game.lobbyT) return;
  game.lobbyT = setTimeout(() => {
    game.lobbyT = null;
    const add = game.pAdd, del = game.pDel;
    game.pAdd = []; game.pDel = [];
    io.to(game.hostId).emit('lobby:update', { added: add, removed: del, count: game.players.size });
  }, 200);
}
function queueProgress(game) {
  if (game.progT) return;
  game.progT = setTimeout(() => {
    game.progT = null;
    if (game.state === 'question')
      io.to(game.hostId).emit('question:progress', { answered: answeredConnected(game), total: connectedCount(game) });
  }, 200);
}

function endGame(game, reason) {
  clearTimeout(game.timer); clearTimeout(game.lobbyT); clearTimeout(game.progT); clearTimeout(game.hostGoneT);
  games.delete(game.pin);
  io.to(room(game)).emit('game:ended', { reason });
  io.in(room(game)).socketsLeave([room(game), proom(game)]);
}

function imgInfo(game) {
  const q = game.quiz.questions[game.qIndex];
  return q.image ? { image: true, imageUrl: `/img/${game.pin}/${game.qIndex}` } : { image: false };
}
function audioInfo(game, forHost) {
  const q = game.quiz.questions[game.qIndex];
  if (!q.audio) return { audio: false };
  if (forHost) return { audio: true, audioUrl: `/audio/${game.pin}/${game.qIndex}?k=${game.hostKey}`, playOnPlayers: !!q.playOnPlayers };
  return q.playOnPlayers ? { audio: true, audioUrl: `/audio/${game.pin}/${game.qIndex}` } : { audio: false };
}
function questionPayloadFor(game, remaining) {
  const q = game.quiz.questions[game.qIndex];
  return { index: game.qIndex, total: game.quiz.questions.length, count: q.options.length, time: remaining, ...imgInfo(game), ...audioInfo(game, false) };
}

function sendQuestion(game) {
  const q = game.quiz.questions[game.qIndex];
  game.state = 'question';
  game.answers = new Map();
  game.qStart = Date.now();
  for (const p of game.players.values()) { p.last = null; p.lastEnd = null; }
  io.to(game.hostId).emit('question:start', {
    index: game.qIndex, total: game.quiz.questions.length, text: q.text, options: q.options, time: q.time, points: q.points, ...imgInfo(game), ...audioInfo(game, true),
  });
  io.to(proom(game)).emit('question:start', questionPayloadFor(game, q.time));
  game.timer = setTimeout(() => endQuestion(game), q.time * 1000 + 300);
}

function endQuestion(game) {
  if (game.state !== 'question') return;
  clearTimeout(game.timer);
  game.state = 'results';
  const q = game.quiz.questions[game.qIndex];
  const dist = q.options.map(() => 0);
  for (const a of game.answers.values()) dist[a.choice]++;
  const rank = ranking(game);
  const byKey = new Map(rank.map(r => [r.key, r]));
  for (const p of game.players.values()) {
    const last = p.last || { answered: false, correct: false, points: 0 };
    if (!last.answered) p.streak = 0; // skipping a question breaks the streak
    p.lastEnd = {
      correct: q.correct, answered: last.answered, wasCorrect: last.correct, points: last.points,
      score: p.score, rank: byKey.get(p.key).rank, total: rank.length, streak: p.streak,
    };
    if (p.connected) io.to(p.sid).emit('question:end', p.lastEnd);
  }
  io.to(game.hostId).emit('question:results', {
    correct: q.correct, distribution: dist, options: q.options, text: q.text,
    last: game.qIndex === game.quiz.questions.length - 1,
  });
}

function showLeaderboard(game) {
  game.state = 'leaderboard';
  io.to(game.hostId).emit('leaderboard', {
    top: ranking(game).slice(0, 10).map(({ name, score, rank }) => ({ name, score, rank })),
    last: game.qIndex === game.quiz.questions.length - 1,
  });
}

function finalFor(p, r) {
  const me = r.find(x => x.key === p.key);
  return { rank: me.rank, score: me.score, total: r.length };
}
function finish(game) {
  game.state = 'final';
  const r = ranking(game);
  io.to(game.hostId).emit('game:final', { ranking: r.slice(0, 10).map(({ name, score, rank }) => ({ name, score, rank })) });
  for (const p of game.players.values()) if (p.connected) io.to(p.sid).emit('game:final', finalFor(p, r));
}

// ---------- Sockets ----------
io.use((socket, next) => {
  const ip = clientIp(socket.request);
  const n = connPerIp.get(ip) || 0;
  if (n >= MAX_CONN_PER_IP) return next(new Error('too many connections'));
  connPerIp.set(ip, n + 1);
  socket.data.ip = ip;
  next();
});

const DENIED = { ok: false, error: 'Yetkisiz.' };
io.on('connection', (socket) => {
  const ip = socket.data.ip;
  // one bad event must not crash the process (and every running game with it)
  const rawOn = socket.on.bind(socket);
  socket.on = (ev, fn) => rawOn(ev, (...a) => { try { return fn(...a); } catch (e) { console.error(`Olay hatası (${ev}):`, e); } });
  socket.data.isHost = !HOST_HASH && isLocalReq(socket.request);
  socket.on('disconnect', () => {
    const n = (connPerIp.get(ip) || 1) - 1;
    if (n <= 0) connPerIp.delete(ip); else connPerIp.set(ip, n);
  });

  // ----- host auth -----
  // non-hosts never get to run quiz handlers (large payloads are only useful to authenticated hosts)
  socket.use((packet, next) => {
    if (!socket.data.isHost && typeof packet[0] === 'string' && packet[0].startsWith('quiz:')) {
      const cb = packet[packet.length - 1];
      if (typeof cb === 'function') cb(packet[0] === 'quiz:list' ? [] : DENIED);
      return;
    }
    next();
  });
  socket.on('host:auth', (pw, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (socket.data.isHost) return cb({ ok: true });
    if (!HOST_HASH) return cb({ ok: false, error: 'Host erişimi yalnızca localhost üzerinden açıktır (HOST_PASSWORD tanımlı değil).' });
    if (!hit('authfail:' + ip, 5, 60000, true)) return cb({ ok: false, error: 'Çok fazla hatalı deneme. Bir dakika sonra tekrar dene.' });
    if (typeof pw === 'string' && pw.length <= 200 && crypto.timingSafeEqual(sha(pw), HOST_HASH)) {
      socket.data.isHost = true;
      return cb({ ok: true });
    }
    hit('authfail:' + ip, 5, 60000);
    cb({ ok: false, error: 'Parola yanlış.' });
  });
  // ----- host: quiz management -----
  socket.on('quiz:list', (_, cb) => {
    if (typeof cb !== 'function') return;
    cb(socket.data.isHost ? loadQuizzes().map(quizSummary) : []);
  });

  socket.on('quiz:get', (id, cb) => {
    if (typeof cb !== 'function') return;
    if (!socket.data.isHost) return cb(null);
    cb(loadQuizzes().find(x => x.id === id) || null);
  });

  // host-only: upload one image (<= ~1.4 MB) and get a reference to use in quiz:save
  socket.on('quiz:image', (dataUrl, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!socket.data.isHost) return cb(DENIED);
    if (typeof dataUrl !== 'string' || dataUrl.length > MAX_IMG_LEN || !IMG_RE.test(dataUrl)) return cb({ ok: false, error: 'Geçersiz veya çok büyük görsel.' });
    const imgs = socket.data.imgs || (socket.data.imgs = new Map());
    let size = 0; for (const v of imgs.values()) size += v.length;
    if (imgs.size >= 100 || size + dataUrl.length > MAX_QUIZ_BYTES) return cb({ ok: false, error: 'Çok fazla bekleyen görsel.' });
    const ref = crypto.randomBytes(8).toString('hex');
    imgs.set(ref, dataUrl);
    cb({ ok: true, ref });
  });

  // host-only: chunked audio upload. Each chunk <= 512 KB of the data URL string; chunks must arrive in order.
  socket.on('quiz:audioChunk', (p, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!socket.data.isHost) return cb(DENIED);
    const bad = (m) => { if (p && typeof p.uploadId === 'string' && socket.data.ups) socket.data.ups.delete(p.uploadId); cb({ ok: false, error: m || 'Geçersiz ses yüklemesi.' }); };
    if (!p || typeof p !== 'object' || typeof p.uploadId !== 'string' || !/^[\w-]{1,40}$/.test(p.uploadId) || typeof p.data !== 'string') return cb({ ok: false, error: 'Geçersiz ses yüklemesi.' });
    const index = p.index, total = p.total;
    if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || total > 10 || index < 0 || index >= total) return bad();
    if (p.data.length > 512 * 1024) return bad('Parça çok büyük.');
    const ups = socket.data.ups || (socket.data.ups = new Map());
    let up = ups.get(p.uploadId);
    if (!up) {
      if (index !== 0) return bad();
      if (ups.size >= 3) return bad('Çok fazla eşzamanlı yükleme.');
      up = { total, next: 0, parts: [], size: 0 };
      ups.set(p.uploadId, up);
    }
    if (up.total !== total || up.next !== index) return bad();
    up.size += p.data.length;
    if (up.size > MAX_AUD_LEN) return bad('Ses dosyası çok büyük (en fazla 3 MB).');
    if (index === 0 && !/^data:audio\/(mpeg|mp3|ogg|wav|x-wav|wave|mp4|x-m4a|aac|webm);base64,/.test(p.data)) return bad('Desteklenmeyen ses türü.');
    up.parts.push(p.data); up.next++;
    if (up.next < up.total) return cb({ ok: true, done: false });
    ups.delete(p.uploadId);
    const full = up.parts.join('');
    const m = AUD_RE.exec(full);
    if (!m || full.length > MAX_AUD_LEN) return cb({ ok: false, error: 'Geçersiz veya çok büyük ses dosyası (en fazla 3 MB).' });
    if (!audioMagicOk(Buffer.from(m[2].slice(0, 64), 'base64'))) return cb({ ok: false, error: 'Dosya geçerli bir ses dosyası değil.' });
    const auds = socket.data.auds || (socket.data.auds = new Map());
    let size = 0; for (const v of auds.values()) size += v.length;
    if (auds.size >= 30 || size + full.length > MAX_QUIZ_BYTES) return cb({ ok: false, error: 'Çok fazla bekleyen ses dosyası.' });
    const ref = crypto.randomBytes(8).toString('hex');
    auds.set(ref, full);
    cb({ ok: true, done: true, ref });
  });

  socket.on('quiz:save', (quiz, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!socket.data.isHost) return cb(DENIED);
    // resolve image references: "ref:<id>" (uploaded via quiz:image) or "keep:<index>" (existing image of this quiz)
    if (quiz && Array.isArray(quiz.questions)) {
      const old = typeof quiz.id === 'string' ? loadQuizzes().find(x => x.id === quiz.id) : null;
      const used = [], usedA = [];
      quiz = { ...quiz, questions: quiz.questions.map(x => {
        if (!x || typeof x !== 'object') return x;
        const r = typeof x.image === 'string' && x.image.length < 40 ? x.image : '';
        let image;
        if (r.startsWith('ref:') && socket.data.imgs) { image = socket.data.imgs.get(r.slice(4)); used.push(r.slice(4)); }
        else if (r.startsWith('keep:') && old) { const oq = old.questions[parseInt(r.slice(5), 10)]; image = oq && oq.image; }
        const ra = typeof x.audio === 'string' && x.audio.length < 40 ? x.audio : '';
        let audio;
        if (ra.startsWith('ref:') && socket.data.auds) { audio = socket.data.auds.get(ra.slice(4)); usedA.push(ra.slice(4)); }
        else if (ra.startsWith('keep:') && old) { const oq = old.questions[parseInt(ra.slice(5), 10)]; audio = oq && oq.audio; }
        return { ...x, image, audio };
      }) };
      for (const u of used) socket.data.imgs.delete(u);
      if (socket.data.auds) for (const u of usedA) socket.data.auds.delete(u);
    }
    const clean = sanitizeQuiz(quiz);
    if (!clean) return cb({ ok: false, error: 'Geçersiz quiz. Başlık, soru metni, 2-4 seçenek ve doğru cevap gerekli.' });
    const list = loadQuizzes().slice();
    const i = list.findIndex(x => x.id === clean.id);
    if (i < 0 && list.length >= MAX_QUIZZES) return cb({ ok: false, error: `En fazla ${MAX_QUIZZES} quiz kaydedilebilir.` });
    if (i >= 0) list[i] = clean; else list.push(clean);
    if (storeBroken) return cb({ ok: false, error: 'Quiz dosyası bozuk; veri kaybını önlemek için kayıt kapalı. Sunucu loglarına bak.' });
    saveQuizzes(list).then(() => cb({ ok: true, quiz: clean }), () => cb({ ok: false, error: 'Dosyaya yazılamadı.' }));
  });

  socket.on('quiz:delete', (id, cb) => {
    if (!socket.data.isHost) return typeof cb === 'function' && cb(DENIED);
    const list = loadQuizzes().filter(x => x.id !== id);
    saveQuizzes(list).then(() => typeof cb === 'function' && cb({ ok: true }), () => typeof cb === 'function' && cb({ ok: false }));
  });

  // ----- host: game control -----
  socket.on('game:create', (quizId, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!socket.data.isHost) return cb(DENIED);
    const quiz = loadQuizzes().find(q => q.id === quizId);
    if (!quiz) return cb({ ok: false, error: 'Quiz bulunamadı.' });
    const old = games.get(socket.data.gamePin);
    if (old && old.hostId === socket.id) endGame(old, 'host-restart');
    if (games.size >= MAX_GAMES) return cb({ ok: false, error: 'Sunucuda çok fazla aktif oyun var, sonra tekrar dene.' });
    let mine = 0;
    for (const g of games.values()) if (g.ip === ip) mine++;
    if (mine >= MAX_GAMES_PER_IP) return cb({ ok: false, error: 'Aynı anda en fazla 3 oyun açabilirsin.' });
    const game = {
      pin: newPin(), hostId: socket.id, hostKey: crypto.randomBytes(16).toString('hex'), ip, quiz, players: new Map(),
      state: 'lobby', qIndex: -1, answers: new Map(), qStart: 0, timer: null,
      lobbyT: null, progT: null, hostGoneT: null, pAdd: [], pDel: [], banned: new Set(),
    };
    games.set(game.pin, game);
    socket.data.gamePin = game.pin;
    socket.data.role = 'host';
    socket.join(room(game));
    cb({ ok: true, pin: game.pin, hostKey: game.hostKey, title: quiz.title, total: quiz.questions.length });
  });

  socket.on('game:start', () => {
    if (!socket.data.isHost) return;
    const game = games.get(socket.data.gamePin);
    if (!game || game.hostId !== socket.id || game.state !== 'lobby') return;
    if (game.players.size === 0) return socket.emit('error:msg', 'Başlamak için en az bir oyuncu gerekli.');
    game.qIndex = 0;
    sendQuestion(game);
  });

  // "next": question -> results -> leaderboard -> next question / final
  // the client says which screen it is on ({ from, q }); stale or doubled clicks no longer skip a step
  const FROM = { question: 'question', results: 'results', lb: 'leaderboard' };
  socket.on('game:next', (d) => {
    if (!socket.data.isHost) return;
    const game = games.get(socket.data.gamePin);
    if (!game || game.hostId !== socket.id) return;
    if (!d || typeof d !== 'object' || FROM[d.from] !== game.state || d.q !== game.qIndex) return;
    if (game.state === 'question') endQuestion(game);
    else if (game.state === 'results') showLeaderboard(game);
    else if (game.state === 'leaderboard') {
      if (game.qIndex >= game.quiz.questions.length - 1) finish(game);
      else { game.qIndex++; sendQuestion(game); }
    }
  });

  socket.on('game:end', () => {
    if (!socket.data.isHost) return;
    const game = games.get(socket.data.gamePin);
    if (game && game.hostId === socket.id) endGame(game, 'host-ended');
  });

  socket.on('player:kick', (name) => {
    if (!socket.data.isHost) return;
    const game = games.get(socket.data.gamePin);
    if (!game || game.hostId !== socket.id || game.state !== 'lobby') return;
    const p = game.players.get(keyOf(String(name)));
    if (!p) return;
    game.players.delete(p.key);
    game.banned.add(p.key); // kicked players cannot rejoin this game under the same name
    queueLobby(game, null, p.name);
    io.to(p.sid).emit('game:ended', { reason: 'kicked' });
    const s = io.sockets.sockets.get(p.sid);
    if (s) { s.leave(room(game)); s.leave(proom(game)); s.data.gamePin = null; s.data.playerKey = null; }
  });

  // ----- player -----
  socket.on('player:join', (data, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!hit('join:' + ip, JOIN_MAX_PER_IP, 10000) || !hit('joins:' + socket.id, 10, 10000))
      return cb({ ok: false, error: 'Çok fazla deneme. Biraz bekleyip tekrar dene.' });
    const pin = String((data && data.pin) || '').trim();
    const name = String((data && data.name) || '').trim().replace(/\s+/g, ' ').slice(0, 16);
    const game = games.get(pin);
    if (!game) return cb({ ok: false, error: 'Bu PIN ile bir oyun bulunamadı.' });
    if (!name) return cb({ ok: false, error: 'Takma ad gerekli.' });
    const key = keyOf(name);
    if (game.banned.has(key)) return cb({ ok: false, error: 'Bu oyuna katılman engellendi.' });
    if (socket.data.gamePin && (socket.data.gamePin !== pin || socket.data.playerKey !== key)) leavePlayer(socket);
    let p = game.players.get(key);

    if (p) {
      // reconnect: same nickname, only if the previous socket is gone
      const tok = data && typeof data.token === 'string' ? data.token : '';
      const okTok = tok.length === p.token.length && crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(p.token));
      if (!okTok) return cb({ ok: false, error: 'Bu takma ad zaten kullanılıyor.' });
      p.sid = socket.id; p.connected = true;
    } else {
      if (game.state !== 'lobby') return cb({ ok: false, error: 'Oyun zaten başladı.' });
      if (game.players.size >= MAX_PLAYERS) return cb({ ok: false, error: 'Oyun dolu.' });
      p = { key, name, token: crypto.randomBytes(24).toString('hex'), sid: socket.id, connected: true, score: 0, streak: 0, last: null, lastEnd: null };
      game.players.set(key, p);
      queueLobby(game, name, null);
    }
    socket.data.gamePin = pin; socket.data.playerKey = key; socket.data.role = 'player';
    socket.join(room(game)); socket.join(proom(game));
    const rejoined = game.state !== 'lobby';
    cb({ ok: true, name: p.name, token: p.token, rejoined, score: p.score });
    if (rejoined) resync(game, p, socket);
  });

  function resync(game, p, s) {
    if (game.state === 'question') {
      const q = game.quiz.questions[game.qIndex];
      const remaining = Math.max(1, Math.round((q.time * 1000 - (Date.now() - game.qStart)) / 1000));
      if (p.last && p.last.answered) {
        s.emit('answer:ack', { correct: p.last.correct, points: p.last.points, streak: p.streak, score: p.score });
      } else s.emit('question:start', questionPayloadFor(game, remaining));
      queueProgress(game);
    } else if (game.state === 'results' || game.state === 'leaderboard') {
      if (p.lastEnd) s.emit('question:end', p.lastEnd);
    } else if (game.state === 'final') {
      s.emit('game:final', finalFor(p, ranking(game)));
    }
  }

  socket.on('player:answer', (choice) => {
    const game = games.get(socket.data.gamePin);
    if (!game || game.state !== 'question') return;
    const p = game.players.get(socket.data.playerKey);
    if (!p || p.sid !== socket.id || game.answers.has(p.key)) return;
    const q = game.quiz.questions[game.qIndex];
    choice = Number(choice);
    if (!Number.isInteger(choice) || choice < 0 || choice >= q.options.length) return;
    const elapsed = Math.min(Date.now() - game.qStart, q.time * 1000); // server time only
    const correct = choice === q.correct;
    let points = 0;
    if (correct) {
      p.streak++;
      const speed = Math.round(q.points * (1 - (elapsed / (q.time * 1000)) / 2)); // 50%..100% of max
      const bonus = Math.min(p.streak - 1, 5) * Math.round(q.points * 0.05); // streak bonus, max +25%
      points = speed + bonus;
      p.score += points;
    } else p.streak = 0;
    p.last = { answered: true, correct, points };
    game.answers.set(p.key, { choice });
    socket.emit('answer:ack', { correct, points, streak: p.streak, score: p.score });
    maybeEndQuestion(game);
  });

  function leavePlayer(s) {
    const game = games.get(s.data.gamePin);
    const key = s.data.playerKey;
    s.data.gamePin = null; s.data.playerKey = null;
    if (!game || !key) return;
    const p = game.players.get(key);
    if (!p || p.sid !== s.id) return;
    s.leave(room(game)); s.leave(proom(game));
    if (game.state === 'lobby') {
      game.players.delete(key);
      queueLobby(game, null, p.name);
    } else {
      p.connected = false; // keep score so they can rejoin with the same nickname
      maybeEndQuestion(game);
    }
  }

  socket.on('player:leave', () => leavePlayer(socket));

  socket.on('disconnect', () => {
    const game = games.get(socket.data.gamePin);
    if (!game) return;
    if (game.hostId === socket.id) {
      // short host outages (Wi-Fi blip, page reload) should not end the event
      game.hostId = null;
      clearTimeout(game.hostGoneT);
      game.hostGoneT = setTimeout(() => endGame(game, 'host-left'), HOST_GRACE_MS);
    } else leavePlayer(socket);
  });

  // host reconnects to a running game with its hostKey
  socket.on('host:resume', (d, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    if (!socket.data.isHost || !d || typeof d !== 'object') return cb(DENIED);
    const game = games.get(String(d.pin));
    const k = typeof d.hostKey === 'string' ? d.hostKey : '';
    if (!game || k.length !== game.hostKey.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(game.hostKey))) return cb({ ok: false });
    const prev = game.hostId && io.sockets.sockets.get(game.hostId);
    if (prev && prev.id !== socket.id) { prev.data.gamePin = null; prev.leave(room(game)); }
    clearTimeout(game.hostGoneT); game.hostGoneT = null;
    game.hostId = socket.id;
    socket.data.gamePin = game.pin; socket.data.role = 'host';
    socket.join(room(game));
    cb({ ok: true, pin: game.pin, title: game.quiz.title, total: game.quiz.questions.length, state: game.state,
      players: [...game.players.values()].map(p => p.name) });
    resendHost(game);
  });
  function resendHost(game) {
    const q = game.quiz.questions[game.qIndex];
    const base = () => ({ index: game.qIndex, total: game.quiz.questions.length, text: q.text, options: q.options, points: q.points, ...imgInfo(game) });
    if (game.state === 'question') {
      const remaining = Math.max(1, Math.round((q.time * 1000 - (Date.now() - game.qStart)) / 1000));
      io.to(game.hostId).emit('question:start', { ...base(), time: remaining, ...audioInfo(game, true) });
      queueProgress(game);
    } else if (game.state === 'results') {
      const dist = q.options.map(() => 0);
      for (const a of game.answers.values()) dist[a.choice]++;
      io.to(game.hostId).emit('question:start', { ...base(), time: 0, audio: false });
      io.to(game.hostId).emit('question:results', { correct: q.correct, distribution: dist, options: q.options, text: q.text, last: game.qIndex === game.quiz.questions.length - 1 });
    } else if (game.state === 'leaderboard') showLeaderboard(game);
    else if (game.state === 'final') finish(game);
  }
});

process.on('uncaughtException', (e) => console.error('Yakalanmamış hata:', e));
process.on('unhandledRejection', (e) => console.error('Yakalanmamış promise reddi:', e));

function lanIps() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

loadQuizzes(); // validate the data file at startup (warns loudly if it is corrupt)
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Quiz Night çalışıyor: http://localhost:${PORT}`);
  for (const ip of lanIps()) console.log(`  Yerel ağ (telefonlar için): http://${ip}:${PORT}   |   Host: http://${ip}:${PORT}/host`);
});
