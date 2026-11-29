// Host parolası için HOST_PASSWORD ortam değişkenini ayarlayın (localhost'ta parolasız sunucuda gerekmez).
// Kullanım: node scripts/loadtest.js [sunucuUrl] [oyuncuSayisi]
// Bir oyun oluşturur, N sahte oyuncuyu katar, tüm soruları rastgele cevaplatır.
const { io } = require('socket.io-client');
const URL = process.argv[2] || 'http://localhost:3000';
const N = parseInt(process.argv[3], 10) || 100;
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const emit = (s, ev, d) => new Promise(r => s.emit(ev, d, r));

(async () => {
  const t0 = Date.now();
  const host = io(URL, { transports: ['websocket'] });
  await new Promise(r => host.on('connect', r));
  const auth = await emit(host, 'host:auth', process.env.HOST_PASSWORD || '');
  if (!auth.ok) { console.log('Host doğrulanamadı:', auth.error); process.exit(1); }
  const quizzes = await emit(host, 'quiz:list', null);
  const game = await emit(host, 'game:create', quizzes[0].id);
  console.log('PIN:', game.pin, '| quiz:', game.title);

  let joinFail = 0, answers = 0, acks = 0, ends = 0, finals = 0, lastCount = 0;
  const lat = [];
  const players = [];
  await Promise.all(Array.from({ length: N }, async (_, i) => {
    const s = io(URL, { transports: ['websocket'] });
    await new Promise(r => s.on('connect', r));
    s.on('question:start', (q) => {
      setTimeout(() => { const sent = Date.now(); answers++; s.once('answer:ack', () => { acks++; lat.push(Date.now() - sent); }); s.emit('player:answer', Math.floor(Math.random() * q.count)); }, Math.random() * 1500);
    });
    s.on('question:end', () => ends++);
    s.on('game:final', () => finals++);
    const res = await emit(s, 'player:join', { pin: game.pin, name: 'Bot' + i });
    if (!res.ok) joinFail++;
    players.push(s);
  }));
  host.on('lobby:update', (d) => { lastCount = d.count; });
  await wait(600);
  console.log(`Katılan: ${players.length - joinFail}/${N}, başarısız: ${joinFail}`);

  let lbTop = 0;
  host.on('leaderboard', (d) => { lbTop = d.top.length; });
  const done = new Promise(r => host.on('game:final', (d) => r(d)));
  let results = 0;
  host.on('question:results', () => { results++; setTimeout(() => host.emit('game:next'), 100); });
  host.on('leaderboard', () => setTimeout(() => host.emit('game:next'), 100));
  host.emit('game:start');
  const fin = await Promise.race([done, wait(120000).then(() => null)]);

  await wait(800);
  lat.sort((a, b) => a - b);
  const p = (q) => lat[Math.floor(lat.length * q)] || 0;
  console.log(`Sonuç: ${fin ? 'OYUN TAMAMLANDI' : 'ZAMAN AŞIMI'} | süre ${((Date.now() - t0) / 1000).toFixed(1)} sn`);
  console.log(`Soru sonucu: ${results} | cevap gönderilen: ${answers}, onaylanan: ${acks}, question:end alınan: ${ends}, final alan oyuncu: ${finals}`);
  console.log(`Cevap onayı gecikmesi ms: p50=${p(0.5)} p95=${p(0.95)} max=${lat[lat.length - 1] || 0} | host leaderboard satırı: ${lbTop}`);
  if (fin) console.log('Podyum:', fin.ranking.slice(0, 3).map(r => `${r.name}:${r.score}`).join(', '));
  players.forEach(s => s.close()); host.close();
  process.exit(fin && !joinFail && finals === N - joinFail ? 0 : 1);
})();
