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
