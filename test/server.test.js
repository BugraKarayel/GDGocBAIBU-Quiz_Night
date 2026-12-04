const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io } = require('socket.io-client');

const PORT = 3100 + Math.floor(Math.random() * 500);
const URL = `http://127.0.0.1:${PORT}`;
const PW = 'test-password';
let proc, dataDir;
const sockets = [];

const connect = () => new Promise((res, rej) => {
  const s = io(URL, { transports: ['websocket'], forceNew: true });
  sockets.push(s);
  s.on('connect', () => res(s));
  s.on('connect_error', rej);
});
const call = (s, ev, ...args) => new Promise(res => s.emit(ev, ...args, res));
const once = (s, ev) => new Promise(res => s.once(ev, res));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-test-'));
  proc = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), HOST_PASSWORD: PW, DATA_DIR: dataDir },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(URL + '/healthz'); if (r.ok) return; } catch (_) {}
    await sleep(100);
  }
  throw new Error('server did not start');
});
after(() => {
  sockets.forEach(s => s.close());
  if (proc) proc.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('healthz', async () => {
  assert.equal(await (await fetch(URL + '/healthz')).text(), 'ok');
});

test('host auth: wrong password rejected, right password returns a session token', async () => {
  const s = await connect();
  assert.equal((await call(s, 'host:auth', 'wrong')).ok, false);
  const ok = await call(s, 'host:auth', PW);
  assert.equal(ok.ok, true);
  assert.match(ok.token, /^[0-9a-f]{48}$/);
});

test('host auth: a session token works on a new socket, a forged one does not', async () => {
  const a = await connect();
  const { token } = await call(a, 'host:auth', PW);
  const b = await connect();
  assert.equal((await call(b, 'host:auth', { token })).ok, true);
  const c = await connect();
  assert.equal((await call(c, 'host:auth', { token: 'f'.repeat(48) })).ok, false);
});

test('non-host cannot save or read quizzes', async () => {
  const s = await connect();
  assert.equal((await call(s, 'quiz:save', { title: 'x', questions: [] })).ok, false);
  assert.deepEqual(await call(s, 'quiz:list', null), []);
});

test('empty DATA_DIR is seeded with the bundled sample quizzes', async () => {
  const s = await connect();
  await call(s, 'host:auth', PW);
  const list = await call(s, 'quiz:list', null);
  assert.ok(list.length >= 1);
});

test('full game: join, answer, lock, reveal, final', async () => {
  const host = await connect();
  await call(host, 'host:auth', PW);
  const quiz = { title: 'Test', questions: [
    { text: 'Q1', options: ['a', 'b'], correct: 0, time: 20, points: 1000 },
    { text: 'Q2', options: ['a', 'b'], correct: 1, time: 20, points: 1000 },
  ] };
  const saved = await call(host, 'quiz:save', quiz);
  assert.equal(saved.ok, true);
  const g = await call(host, 'game:create', saved.quiz.id);
  assert.equal(g.ok, true);
  assert.match(g.pin, /^\d{6}$/);

  const p = await connect();
  const joined = await call(p, 'player:join', { pin: g.pin, name: 'Ayşe' });
  assert.equal(joined.ok, true);
  assert.equal((await call(await connect(), 'player:join', { pin: g.pin, name: 'ayşe' })).ok, false, 'duplicate nickname');

  await sleep(300);
  const started = once(p, 'question:start');
  host.emit('game:start');
  await started;
  p.emit('player:answer', 0);
  await once(p, 'answer:ack');
  host.emit('game:next', { from: 'question' });
  await once(host, 'question:locked');
  await sleep(300);
  const results = once(host, 'question:results');
  host.emit('game:next', { from: 'locked' });
  const r = await results;
  assert.equal(r.correct, 0);
  assert.ok(r.top[0].score >= 500 && r.top[0].score <= 1000);
  await sleep(300);
  const next = once(p, 'question:start');
  host.emit('game:next', { from: 'results' });
  await next;
});

test('late joiners are refused once the game started', async () => {
  const host = await connect();
  await call(host, 'host:auth', PW);
  const list = await call(host, 'quiz:list', null);
  const g = await call(host, 'game:create', list[0].id);
  const p1 = await connect();
  await call(p1, 'player:join', { pin: g.pin, name: 'Bir' });
  await sleep(300);
  host.emit('game:start');
  await sleep(300);
  const late = await call(await connect(), 'player:join', { pin: g.pin, name: 'Iki' });
  assert.equal(late.ok, false);
});

// ---------- question types: estimate / text ----------
// the server allows 3 open games per IP, so every game test ends its game
const gameHosts = [];
const gtest = (name, fn) => test(name, async () => { try { await fn(); } finally { while (gameHosts.length) gameHosts.pop().emit('game:end'); } });
async function setupGame(questions, names) {
  const host = await connect();
  gameHosts.push(host);
  await call(host, 'host:auth', PW);
  const saved = await call(host, 'quiz:save', { title: 'Tip ' + Math.random().toString(36).slice(2, 8), questions });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const g = await call(host, 'game:create', saved.quiz.id);
  assert.equal(g.ok, true);
  const players = {};
  for (const n of names) {
    const s = await connect();
    assert.equal((await call(s, 'player:join', { pin: g.pin, name: n })).ok, true);
    players[n] = s;
  }
  await sleep(300);
  return { host, players };
}
// opens the question (trigger), every player answers, host locks and reveals; returns host results and each player's question:end
async function playQuestion({ host, players }, trigger, answers) {
  const names = Object.keys(players);
  await sleep(300); // the server ignores game:next calls closer than 250 ms
  const starts = Promise.all(names.map(n => once(players[n], 'question:start')));
  trigger();
  await starts;
  for (const [n, v] of Object.entries(answers)) {
    const ack = once(players[n], 'answer:ack');
    players[n].emit('player:answer', v);
    assert.equal((await ack).ok, true);
  }
  await sleep(300);
  host.emit('game:next', { from: 'question' });
  await once(host, 'question:locked');
  await sleep(300);
  const ends = Promise.all(names.map(n => once(players[n], 'question:end')));
  const results = once(host, 'question:results');
  host.emit('game:next', { from: 'locked' });
  const r = await results;
  const e = await ends;
  return { r, end: Object.fromEntries(names.map((n, i) => [n, e[i]])) };
}

test('sanitizeQuiz validates question types', async () => {
  const host = await connect();
  await call(host, 'host:auth', PW);
  const base = { time: 20, points: 1000 };
  assert.equal((await call(host, 'quiz:save', { title: 'bad1', questions: [{ ...base, text: 'q', type: 'estimate' }] })).ok, false, 'estimate needs answer');
  assert.equal((await call(host, 'quiz:save', { title: 'bad2', questions: [{ ...base, text: 'q', type: 'text', accepted: [] }] })).ok, false, 'text needs accepted');
  assert.equal((await call(host, 'quiz:save', { title: 'bad3', questions: [{ ...base, text: 'q' }] })).ok, false, 'choice still needs options');
  const ok = await call(host, 'quiz:save', { title: 'good', questions: [{ ...base, text: 'q', type: 'estimate', answer: 15, answerMax: 12, unit: 'dk' }, { ...base, text: 't', type: 'text', accepted: ['a', ' ', 'b'] }] });
  assert.equal(ok.ok, true);
  const [e, t] = ok.quiz.questions;
  assert.deepEqual([e.type, e.answer, e.answerMax, e.unit], ['estimate', 12, 15, 'dk'], 'range ends are ordered');
  assert.deepEqual(t.accepted, ['a', 'b']);
  assert.equal(e.options, undefined);
});

gtest('estimate: closest bonus, error range, Turkish number input', async () => {
  const ctx = await setupGame([
    { text: 'Tahmin 1', type: 'estimate', answer: 1000, unit: 'm', time: 20, points: 1000 },
    { text: 'Tahmin 2', type: 'estimate', answer: 12, answerMax: 15, unit: 'dk', time: 20, points: 1000 },
  ], ['A', 'B', 'C']);
  const { host } = ctx;
  // Q1: A exact, B 10% off (1.100 = thousands dot), C 60% off
  const q1 = await playQuestion(ctx, () => host.emit('game:start'), { A: '1000', B: '1.100', C: '400' });
  assert.equal(q1.r.type, 'estimate');
  assert.equal(q1.r.answerText, '1.000 m');
  assert.equal(q1.r.closest[0].name, 'A');
  assert.equal(q1.r.closest[0].text, '1.000 m');
  assert.equal(q1.r.closest.length, 3);
  assert.ok(q1.end.A.points >= 1200 && q1.end.A.points <= 1250, 'accuracy + 20% closest bonus + small speed part: ' + q1.end.A.points);
  assert.equal(q1.end.A.closest, true);
  assert.ok(q1.end.B.points >= 800 && q1.end.B.points <= 850, 'B: ' + q1.end.B.points);
  assert.equal(q1.end.B.closest, false);
  assert.equal(q1.end.B.wasCorrect, true, '10% off still counts for the streak');
  assert.equal(q1.end.C.points, 0, '50% off or worse scores nothing');
  assert.equal(q1.end.C.wasCorrect, false);
  assert.equal(q1.end.B.myText, '1.100 m');
  // Q2: true answer is the range 12-15; 13 and 12 are inside (tie shares the bonus), 16 is 1 away
  const q2 = await playQuestion(ctx, () => host.emit('game:next', { from: 'results' }), { A: '13', B: '16', C: '12' });
  assert.equal(q2.r.answerText, '12–15 dk');
  assert.ok(q2.end.A.closest && q2.end.C.closest, 'ties share the closest bonus');
  assert.equal(q2.end.B.closest, false);
  assert.equal(q2.end.A.diff, 'Aralığın içinde');
  assert.equal(q2.end.B.diff, '+1 dk');
  assert.ok(q2.end.C.points >= 1200 && q2.end.C.points <= 1250, 'C: ' + q2.end.C.points);
  assert.ok(q2.end.A.points >= 1250 && q2.end.A.points <= 1300, 'A has a 2-streak bonus: ' + q2.end.A.points);
  assert.ok(q2.end.B.points >= 900 && q2.end.B.points <= 960, 'B: ' + q2.end.B.points);
  assert.equal(q2.r.top[0].name, 'A');
});

gtest('estimate: invalid input is rejected and can be corrected, only one submission counts', async () => {
  const ctx = await setupGame([{ text: 'Sayı', type: 'estimate', answer: 8849, unit: 'm', time: 20, points: 1000 }], ['Solo']);
  const p = ctx.players.Solo;
  const started = once(p, 'question:start');
  ctx.host.emit('game:start');
  await started;
  const bad = once(p, 'answer:ack');
  p.emit('player:answer', 'abc');
  assert.equal((await bad).ok, false);
  const good = once(p, 'answer:ack');
  p.emit('player:answer', '8,5');
  const a = await good;
  assert.equal(a.ok, true);
  assert.equal(a.value, 8.5);
  assert.equal(a.text, '8,5 m');
  let second = false;
  p.once('answer:ack', () => { second = true; });
  p.emit('player:answer', '8849');
  await sleep(300);
  assert.equal(second, false, 'a second answer is ignored');
});

gtest('text: Turkish characters, punctuation, typo tolerance and wrong answers', async () => {
  const ctx = await setupGame([
    { text: 'Atasözü?', type: 'text', accepted: ['Ağaç yaşken eğilir'], time: 20, points: 1000 },
  ], ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);
  const { r, end } = await playQuestion(ctx, () => ctx.host.emit('game:start'), {
    T1: 'agac yasken egilir', T2: '  AĞAÇ   YAŞKEN EĞİLİR!! ', T3: 'agac yasken egilr', T4: 'Bilmiyorum', T5: 'bilmiyorum.', T6: 'Erken kalkan yol alır',
  });
  assert.equal(r.type, 'text');
  assert.equal(r.answerText, 'Ağaç yaşken eğilir');
  assert.deepEqual(['T1', 'T2', 'T3'].map(n => end[n].wasCorrect), [true, true, true]);
  assert.deepEqual(['T4', 'T5', 'T6'].map(n => end[n].wasCorrect), [false, false, false]);
  assert.ok(end.T1.points >= 700 && end.T1.points <= 1000, 'speed scaled like choice: ' + end.T1.points);
  assert.equal(end.T4.points, 0);
  assert.equal(end.T4.myText, 'Bilmiyorum');
  assert.equal(end.T4.correctText, 'Ağaç yaşken eğilir');
  assert.equal(r.correctCount, 3);
  assert.equal(r.answered, 6);
  assert.equal(r.pct, 50);
  assert.equal(r.wrong[0].count, 2, 'most common wrong answer is counted across spellings');
  assert.equal(r.wrong.length, 2);
});

gtest('text: short answers need an exact (normalized) match', async () => {
  const ctx = await setupGame([{ text: 'Marka?', type: 'text', accepted: ['Twitter (X)', 'Twitter', 'X'], time: 20, points: 1000 }, { text: 'Kısa', type: 'text', accepted: ['Işık'], time: 20, points: 1000 }], ['S1', 'S2']);
  const q1 = await playQuestion(ctx, () => ctx.host.emit('game:start'), { S1: 'x', S2: 'twiter' });
  assert.equal(q1.end.S1.wasCorrect, true);
  assert.equal(q1.end.S2.wasCorrect, true, 'one typo on a long answer');
  assert.equal(q1.r.answerText, 'Twitter (X)', 'the first accepted answer is the display answer');
  const q2 = await playQuestion(ctx, () => ctx.host.emit('game:next', { from: 'results' }), { S1: 'ISIK', S2: 'isi' });
  assert.equal(q2.end.S1.wasCorrect, true, 'I/ı/İ/ş/k normalize');
  assert.equal(q2.end.S2.wasCorrect, false, 'no typo tolerance on 4-character answers');
});

gtest('answers and guesses are not leaked before the reveal', async () => {
  const ctx = await setupGame([
    { text: 'Gizli sayı', type: 'estimate', answer: 731913, unit: 'xx', time: 20, points: 1000 },
    { text: 'Gizli metin', type: 'text', accepted: ['Zxqvbn Markası'], time: 20, points: 1000 },
  ], ['L1', 'L2']);
  const seenP = [], seenH = [];
  // L1 guesses wrong; its own ack echoes only its own input, so anything else it receives before the reveal must not contain the answer
  ctx.players.L1.onAny((ev, ...a) => seenP.push(ev + JSON.stringify(a)));
  ctx.host.onAny((ev, ...a) => seenH.push(ev + JSON.stringify(a)));
  // only look at what was sent until the reveal
  const upToReveal = async (answers, trigger) => {
    seenP.length = 0; seenH.length = 0;
    await sleep(300);
    const names = Object.keys(ctx.players);
    const starts = Promise.all(names.map(n => once(ctx.players[n], 'question:start')));
    trigger(); await starts;
    for (const [n, v] of Object.entries(answers)) { const ack = once(ctx.players[n], 'answer:ack'); ctx.players[n].emit('player:answer', v); await ack; }
    await sleep(300);
    ctx.host.emit('game:next', { from: 'question' });
    await once(ctx.host, 'question:locked');
    await sleep(500);
    const snapP = seenP.join('\n'), snapH = seenH.join('\n');
    await sleep(300);
    const res = once(ctx.host, 'question:results');
    ctx.host.emit('game:next', { from: 'locked' });
    await res;
    return { snapP, snapH };
  };
  const a = await upToReveal({ L1: '48151623', L2: '731913' }, () => ctx.host.emit('game:start'));
  assert.ok(!a.snapP.includes('731913') && !a.snapP.includes('731.913'), 'players do not get the estimate answer');
  assert.ok(!a.snapH.includes('731913') && !a.snapH.includes('731.913'), 'host does not get the estimate answer before the reveal');
  assert.ok(!a.snapH.includes('48151623') && !a.snapH.includes('48.151.623'), 'host does not see guesses while the question is open');
  const b = await upToReveal({ L1: 'Qwertyuiop', L2: 'Zxqvbn Markası' }, () => ctx.host.emit('game:next', { from: 'results' }));
  assert.ok(!/zxqvbn/i.test(b.snapP), 'players do not get accepted answers');
  assert.ok(!/zxqvbn/i.test(b.snapH), 'host does not get accepted answers before the reveal');
  assert.ok(!/qwertyuiop/i.test(b.snapH), 'host does not see typed answers while the question is open');
});
