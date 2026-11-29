const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data', 'quizzes.json');

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 20000,
  pingTimeout: 25000,
  maxHttpBufferSize: 1e5,
  perMessageDeflate: false,
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/healthz', (req, res) => res.send('ok'));
app.get('/api/info', (req, res) => res.json({ ips: lanIps(), port: PORT }));

// ---------- Quiz storage ----------
function loadQuizzes() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    return [];
  }
}
function saveQuizzes(list) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}
function sanitizeQuiz(q) {
  if (!q || typeof q !== 'object') return null;
  const title = String(q.title || '').trim().slice(0, 80);
  if (!title || !Array.isArray(q.questions) || q.questions.length === 0 || q.questions.length > 100) return null;
  const questions = [];
  for (const x of q.questions) {
    const text = String(x.text || '').trim().slice(0, 200);
    const options = (Array.isArray(x.options) ? x.options : []).map(o => String(o || '').trim().slice(0, 100)).filter(Boolean);
    if (!text || options.length < 2 || options.length > 4) return null;
    const correct = Number(x.correct);
    if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) return null;
    const time = Math.min(120, Math.max(5, parseInt(x.time, 10) || 20));
    let points = x.points === undefined || x.points === null || x.points === '' ? 1000 : Number(x.points);
    if (!Number.isFinite(points)) points = 1000;
    points = Math.min(100000, Math.max(0, Math.round(points)));
    questions.push({ text, options, correct, time, points });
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
      io.to(game.hostId).emit('question:progress', { answered: game.answers.size, total: connectedCount(game) });
  }, 200);
}

function endGame(game, reason) {
  clearTimeout(game.timer); clearTimeout(game.lobbyT); clearTimeout(game.progT);
  games.delete(game.pin);
  io.to(room(game)).emit('game:ended', { reason });
  io.in(room(game)).socketsLeave([room(game), proom(game)]);
}

function questionPayloadFor(game, remaining) {
  const q = game.quiz.questions[game.qIndex];
  return { index: game.qIndex, total: game.quiz.questions.length, count: q.options.length, time: remaining };
}

function sendQuestion(game) {
  const q = game.quiz.questions[game.qIndex];
  game.state = 'question';
  game.answers = new Map();
  game.qStart = Date.now();
  for (const p of game.players.values()) { p.last = null; p.lastEnd = null; }
  io.to(game.hostId).emit('question:start', {
    index: game.qIndex, total: game.quiz.questions.length, text: q.text, options: q.options, time: q.time, points: q.points,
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
io.on('connection', (socket) => {
  // ----- host: quiz management -----
  socket.on('quiz:list', (_, cb) => typeof cb === 'function' && cb(loadQuizzes()));

  socket.on('quiz:save', (quiz, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    const clean = sanitizeQuiz(quiz);
    if (!clean) return cb({ ok: false, error: 'Geçersiz quiz. Başlık, soru metni, 2-4 seçenek ve doğru cevap gerekli.' });
    const list = loadQuizzes();
    const i = list.findIndex(x => x.id === clean.id);
    if (i >= 0) list[i] = clean; else list.push(clean);
    try { saveQuizzes(list); } catch (e) { return cb({ ok: false, error: 'Dosyaya yazılamadı.' }); }
    cb({ ok: true, quiz: clean });
  });

  socket.on('quiz:delete', (id, cb) => {
    const list = loadQuizzes().filter(x => x.id !== id);
    try { saveQuizzes(list); } catch (e) { return typeof cb === 'function' && cb({ ok: false }); }
    typeof cb === 'function' && cb({ ok: true });
  });

  // ----- host: game control -----
  socket.on('game:create', (quizId, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    const quiz = loadQuizzes().find(q => q.id === quizId);
    if (!quiz) return cb({ ok: false, error: 'Quiz bulunamadı.' });
    const old = games.get(socket.data.gamePin);
    if (old && old.hostId === socket.id) endGame(old, 'host-restart');
    const game = {
      pin: newPin(), hostId: socket.id, quiz, players: new Map(),
      state: 'lobby', qIndex: -1, answers: new Map(), qStart: 0, timer: null,
      lobbyT: null, progT: null, pAdd: [], pDel: [],
    };
    games.set(game.pin, game);
    socket.data.gamePin = game.pin;
    socket.data.role = 'host';
    socket.join(room(game));
    cb({ ok: true, pin: game.pin, title: quiz.title, total: quiz.questions.length });
  });

  socket.on('game:start', () => {
    const game = games.get(socket.data.gamePin);
    if (!game || game.hostId !== socket.id || game.state !== 'lobby') return;
    if (game.players.size === 0) return socket.emit('error:msg', 'Başlamak için en az bir oyuncu gerekli.');
    game.qIndex = 0;
    sendQuestion(game);
  });

  // "next": question -> results -> leaderboard -> next question / final
  socket.on('game:next', () => {
    const game = games.get(socket.data.gamePin);
    if (!game || game.hostId !== socket.id) return;
    if (game.state === 'question') endQuestion(game);
    else if (game.state === 'results') showLeaderboard(game);
    else if (game.state === 'leaderboard') {
      if (game.qIndex >= game.quiz.questions.length - 1) finish(game);
      else { game.qIndex++; sendQuestion(game); }
    }
  });

  socket.on('game:end', () => {
    const game = games.get(socket.data.gamePin);
    if (game && game.hostId === socket.id) endGame(game, 'host-ended');
  });

  socket.on('player:kick', (name) => {
    const game = games.get(socket.data.gamePin);
    if (!game || game.hostId !== socket.id || game.state !== 'lobby') return;
    const p = game.players.get(keyOf(String(name)));
    if (!p) return;
    game.players.delete(p.key);
    queueLobby(game, null, p.name);
    io.to(p.sid).emit('game:ended', { reason: 'kicked' });
    const s = io.sockets.sockets.get(p.sid);
    if (s) { s.leave(room(game)); s.leave(proom(game)); s.data.gamePin = null; s.data.playerKey = null; }
  });

  // ----- player -----
  socket.on('player:join', (data, cb) => {
    cb = typeof cb === 'function' ? cb : () => {};
    const pin = String((data && data.pin) || '').trim();
    const name = String((data && data.name) || '').trim().replace(/\s+/g, ' ').slice(0, 16);
    const game = games.get(pin);
    if (!game) return cb({ ok: false, error: 'Bu PIN ile bir oyun bulunamadı.' });
    if (!name) return cb({ ok: false, error: 'Takma ad gerekli.' });
    const key = keyOf(name);
    if (socket.data.gamePin && (socket.data.gamePin !== pin || socket.data.playerKey !== key)) leavePlayer(socket);
    let p = game.players.get(key);

    if (p) {
      // reconnect: same nickname, only if the previous socket is gone
      const taken = p.connected && p.sid !== socket.id && io.sockets.sockets.has(p.sid);
      if (taken) return cb({ ok: false, error: 'Bu takma ad zaten kullanılıyor.' });
      p.sid = socket.id; p.connected = true;
    } else {
      if (game.state !== 'lobby') return cb({ ok: false, error: 'Oyun zaten başladı.' });
      if (game.players.size >= 200) return cb({ ok: false, error: 'Oyun dolu.' });
      p = { key, name, sid: socket.id, connected: true, score: 0, streak: 0, last: null, lastEnd: null };
      game.players.set(key, p);
      queueLobby(game, name, null);
    }
    socket.data.gamePin = pin; socket.data.playerKey = key; socket.data.role = 'player';
    socket.join(room(game)); socket.join(proom(game));
    const rejoined = game.state !== 'lobby';
    cb({ ok: true, name: p.name, rejoined, score: p.score });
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
    if (game.answers.size >= connectedCount(game)) endQuestion(game);
    else queueProgress(game);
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
      if (game.state === 'question') {
        if (connectedCount(game) > 0 && game.answers.size >= connectedCount(game)) endQuestion(game);
        else queueProgress(game);
      }
    }
  }

  socket.on('player:leave', () => leavePlayer(socket));

  socket.on('disconnect', () => {
    const game = games.get(socket.data.gamePin);
    if (!game) return;
    if (game.hostId === socket.id) endGame(game, 'host-left');
    else leavePlayer(socket);
  });
});

function lanIps() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Quiz Night çalışıyor: http://localhost:${PORT}`);
  for (const ip of lanIps()) console.log(`  Yerel ağ (telefonlar için): http://${ip}:${PORT}   |   Host: http://${ip}:${PORT}/host`);
});
