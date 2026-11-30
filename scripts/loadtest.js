// Host parolası için HOST_PASSWORD ortam değişkenini ayarlayın (localhost'ta parolasız sunucuda gerekmez).
// Kullanım: node scripts/loadtest.js [sunucuUrl] [oyuncuSayisi]
// Bir oyun oluşturur, N sahte oyuncuyu kademeli katar, katılanlara tüm soruları rastgele cevaplatır.
const { io } = require('socket.io-client');
const URL = process.argv[2] || 'http://localhost:3000';
const N = parseInt(process.argv[3], 10) || 100;
const BATCH = 50, BATCH_GAP = 300, TOTAL_TIMEOUT = 120000;
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const emit = (s, ev, d, ms = 15000) => new Promise(r => {
  const t = setTimeout(() => r({ ok: false, error: 'zaman aşımı (' + ev + ')' }), ms);
  s.emit(ev, d, (x) => { clearTimeout(t); r(x || { ok: false, error: 'boş yanıt' }); });
});
const connect = (ms = 15000) => new Promise((resolve, reject) => {
  const s = io(URL, { transports: ['websocket'], reconnection: false });
  const t = setTimeout(() => { s.close(); reject(new Error('bağlantı zaman aşımı')); }, ms);
  s.on('connect', () => { clearTimeout(t); resolve(s); });
  s.on('connect_error', (e) => { clearTimeout(t); s.close(); reject(new Error('bağlantı hatası: ' + e.message)); });
});

(async () => {
  const t0 = Date.now();
  const deadline = t0 + TOTAL_TIMEOUT;
  const failures = {};
  const fail = (why) => { failures[why] = (failures[why] || 0) + 1; };
  let host;
  try { host = await connect(); } catch (e) { console.log('Host bağlanamadı:', e.message); process.exit(1); }
  const auth = await emit(host, 'host:auth', process.env.HOST_PASSWORD || '');
  if (!auth.ok) { console.log('Host doğrulanamadı:', auth.error); process.exit(1); }
  const quizzes = await emit(host, 'quiz:list', null);
  if (!Array.isArray(quizzes) || !quizzes.length) { console.log('Quiz bulunamadı'); process.exit(1); }
  const game = await emit(host, 'game:create', quizzes[0].id);
  if (!game.pin) { console.log('Oyun oluşturulamadı:', game.error); process.exit(1); }
  console.log('PIN:', game.pin, '| quiz:', game.title, '| hedef oyuncu:', N);

  let answers = 0, acks = 0, ends = 0, finals = 0;
  const lat = [], players = [];
  const joinOne = async (i) => {
    let s;
    try { s = await connect(); } catch (e) { return fail(e.message); }
    s.on('question:start', (q) => {
      setTimeout(() => { const sent = Date.now(); answers++; s.once('answer:ack', () => { acks++; lat.push(Date.now() - sent); }); s.emit('player:answer', Math.floor(Math.random() * q.count)); }, Math.random() * 1500);
    });
    s.on('question:end', () => ends++);
    s.on('game:final', () => finals++);
    const res = await emit(s, 'player:join', { pin: game.pin, name: 'Bot' + i });
    if (!res.ok) { fail('katılma reddedildi: ' + res.error); s.close(); return; }
    players.push(s);
  };
  for (let i = 0; i < N; i += BATCH) {
    await Promise.all(Array.from({ length: Math.min(BATCH, N - i) }, (_, k) => joinOne(i + k)));
    if (i + BATCH < N) await wait(BATCH_GAP);
  }
  const joined = players.length, failed = N - joined;
  const joinSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`Katılan: ${joined}/${N}, başarısız: ${failed} | katılım süresi ${joinSec} sn`);
  Object.entries(failures).forEach(([k, v]) => console.log(`  - ${v} x ${k}`));
  if (!joined) { console.log('Hiç oyuncu katılamadı.'); host.close(); process.exit(1); }

  let lbTop = 0, results = 0;
  let curQ = 0;
  host.on('question:start', (q) => { curQ = q.index; });
  host.on('leaderboard', (d) => { lbTop = d.top.length; setTimeout(() => host.emit('game:next', { from: 'lb', q: curQ }), 100); });
  host.on('question:results', () => { results++; setTimeout(() => host.emit('game:next', { from: 'results', q: curQ }), 100); });
  const done = new Promise(r => host.on('game:final', (d) => r(d)));
  host.emit('game:start');
  const fin = await Promise.race([done, wait(Math.max(1000, deadline - Date.now())).then(() => null)]);

  await wait(800);
  lat.sort((a, b) => a - b);
  const p = (q) => lat[Math.floor(lat.length * q)] || 0;
  console.log(`Sonuç: ${fin ? 'OYUN TAMAMLANDI' : 'ZAMAN AŞIMI'} | toplam süre ${((Date.now() - t0) / 1000).toFixed(1)} sn`);
  console.log(`Soru sonucu: ${results} | cevap gönderilen: ${answers}, onaylanan: ${acks}, question:end alınan: ${ends}, final alan oyuncu: ${finals}/${joined}`);
  console.log(`Cevap onayı gecikmesi ms: p50=${p(0.5)} p95=${p(0.95)} max=${lat[lat.length - 1] || 0} | host leaderboard satırı: ${lbTop}`);
  if (fin) console.log('Podyum:', fin.ranking.slice(0, 3).map(r => `${r.name}:${r.score}`).join(', '));
  const ok = !!fin && !failed && finals === joined && acks === answers;
  console.log(ok ? 'DURUM: BAŞARILI' : 'DURUM: BAŞARISIZ');
  players.forEach(s => s.close()); host.close();
  process.exit(ok ? 0 : 1);
})();
