// Host parolası için HOST_PASSWORD ortam değişkenini ayarlayın (localhost'ta parolasız sunucuda gerekmez).
// Kullanım: node scripts/loadtest.js [sunucuUrl] [oyuncuSayisi]   (QUIZ=<başlıkta geçen metin> ile belirli quiz seçilir)
// Soru tipleri: çoktan seçmeli (rastgele şık), sayı tahmini (rastgele sayı), yazılı cevap (küçük bir listeden rastgele metin).
// Bir oyun oluşturur, N sahte oyuncuyu kademeli katar, katılanlara tüm soruları rastgele cevaplatır.
// Host akışı elle ilerler: bölüm kartı -> (ezber) -> süreyi bitir -> cevabı göster (sonuç + sıralama) -> sonraki; script host gibi her adımda game:next yollar.
const { io } = require('socket.io-client');
const URL = process.argv[2] || 'http://localhost:3000';
const N = parseInt(process.argv[3], 10) || 100;
const BATCH = 50, BATCH_GAP = 300;
let TOTAL_TIMEOUT = 120000;
const STEP_GAP = 400; // sunucu 250 ms'den sık game:next isteklerini yok sayar
const TEXTS = ['Nike', 'Coca Cola', 'Ağaç yaşken eğilir', 'Apple', 'Twitter', 'Demir tavında dövülür', 'bilmiyorum', 'Şişli', 'IKEA', 'Kola'];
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
    const failures = {};
  const fail = (why) => { failures[why] = (failures[why] || 0) + 1; };
  let host;
  try { host = await connect(); } catch (e) { console.log('Host bağlanamadı:', e.message); process.exit(1); }
  const auth = await emit(host, 'host:auth', process.env.HOST_PASSWORD || '');
  if (!auth.ok) { console.log('Host doğrulanamadı:', auth.error); process.exit(1); }
  let deadline = 0;
  const quizzes = await emit(host, 'quiz:list', null);
  if (!Array.isArray(quizzes) || !quizzes.length) { console.log('Quiz bulunamadı'); process.exit(1); }
  const pick = process.env.QUIZ ? quizzes.find(q => q.title.includes(process.env.QUIZ)) : quizzes[0];
  if (!pick) { console.log('Quiz bulunamadı:', process.env.QUIZ); process.exit(1); }
  TOTAL_TIMEOUT = 60000 + pick.count * 8000;
  const game = await emit(host, 'game:create', pick.id);
  if (!game.pin) { console.log('Oyun oluşturulamadı:', game.error); process.exit(1); }
  console.log('PIN:', game.pin, '| quiz:', game.title, '| hedef oyuncu:', N);

  let answers = 0, acks = 0, ends = 0, finals = 0, memQ = 0, cards = 0;
  const lat = [], players = [];
  const joinOne = async (i) => {
    let s;
    try { s = await connect(); } catch (e) { return fail(e.message); }
    // soru tipine göre cevap: çoktan seçmeli = rastgele şık, sayı tahmini = makul aralıkta rastgele sayı, yazılı = küçük listeden rastgele metin
    const payload = (q) => q.type === 'estimate' ? String(Math.floor(Math.random() * 200000) / (Math.random() < 0.5 ? 1 : 100)).replace('.', ',')
      : q.type === 'text' ? TEXTS[Math.floor(Math.random() * TEXTS.length)] : Math.floor(Math.random() * q.count);
    const answer = (q) => {
      setTimeout(() => { const sent = Date.now(); answers++; s.once('answer:ack', () => { acks++; lat.push(Date.now() - sent); }); s.emit('player:answer', payload(q)); }, Math.random() * 1500);
    };
    // ezber sorularında cevap, ezber bitip question:open gelince verilir
    s.on('question:start', (q) => { if (q.memorize) memQ++; else answer(q); });
    s.on('question:open', (q) => answer(q));
    s.on('section:card', () => cards++);
    s.on('question:end', (r) => { ends++; if (r.top && r.top.length) playerTop++; });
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

  let lbTop = 0, playerTop = 0, results = 0, hostCards = 0, locked = 0, hstate = 'idle', qTimer = null;
  const step = (why) => setTimeout(() => host.emit('game:next'), STEP_GAP);
  const questionOpen = () => {
    hstate = 'question';
    clearTimeout(qTimer);
    qTimer = setTimeout(() => { if (hstate === 'question') { hstate = 'locking'; host.emit('game:next'); } }, 8000); // güvenlik: cevaplar gelmezse süreyi host bitirir
  };
  host.on('section:card', () => { hostCards++; hstate = 'section'; step(); });
  host.on('question:start', (q) => { if (q.memorize) { hstate = 'memorize'; step(); } else questionOpen(); });
  host.on('question:open', () => questionOpen());
  host.on('question:progress', (p) => { if (hstate === 'question' && p.answered >= p.total) { hstate = 'locking'; step(); } });
  host.on('question:locked', () => { locked++; clearTimeout(qTimer); hstate = 'locked'; step(); });
  host.on('question:results', (r) => { results++; lbTop = r.top.length; hstate = 'results'; step(); });
  const done = new Promise(r => host.on('game:final', (d) => r(d)));
  deadline = Date.now() + TOTAL_TIMEOUT;
  host.emit('game:start');
  const fin = await Promise.race([done, wait(TOTAL_TIMEOUT).then(() => null)]);

  await wait(800);
  lat.sort((a, b) => a - b);
  const p = (q) => lat[Math.floor(lat.length * q)] || 0;
  console.log(`Sonuç: ${fin ? 'OYUN TAMAMLANDI' : 'ZAMAN AŞIMI'} | toplam süre ${((Date.now() - t0) / 1000).toFixed(1)} sn`);
  console.log(`Bölüm kartı (host/oyuncu): ${hostCards}/${cards} | ezber sorusu: ${memQ} | süre dolan: ${locked}`);
  console.log(`Soru sonucu: ${results} | cevap gönderilen: ${answers}, onaylanan: ${acks}, question:end alınan: ${ends}, final alan oyuncu: ${finals}/${joined}`);
  console.log(`Cevap onayı gecikmesi ms: p50=${p(0.5)} p95=${p(0.95)} max=${lat[lat.length - 1] || 0} | host sıralama satırı: ${lbTop}, ilk5 alan question:end: ${playerTop}/${ends}`);
  if (fin) console.log('Podyum:', fin.ranking.slice(0, 3).map(r => `${r.name}:${r.score}`).join(', '));
  const ok = !!fin && !failed && finals === joined && acks === answers && results === locked && playerTop === ends && lbTop > 0 && (cards === hostCards * joined);
  console.log(ok ? 'DURUM: BAŞARILI' : 'DURUM: BAŞARISIZ');
  players.forEach(s => s.close()); host.close();
  process.exit(ok ? 0 : 1);
})();
