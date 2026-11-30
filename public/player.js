const socket = io();
const $ = (id) => document.getElementById(id);
const SHAPES = ['▲', '◆', '●', '■'];
const tokKey = (pin, name) => 'qn:' + pin + ':' + name.toLocaleLowerCase('tr');
const getTok = (pin, name) => { try { return localStorage.getItem(tokKey(pin, name)) || undefined; } catch (e) { return undefined; } };
const setTok = (pin, name, t) => { try { localStorage.setItem(tokKey(pin, name), t); } catch (e) {} };
const clearToks = (pin) => { try { Object.keys(localStorage).filter(k => k.startsWith('qn:' + pin + ':')).forEach(k => localStorage.removeItem(k)); } catch (e) {} };
document.querySelectorAll('.reload').forEach(b => b.onclick = () => location.reload());
const VIEWS = ['v-join', 'v-lobby', 'v-question', 'v-wait', 'v-result', 'v-final', 'v-ended'];
let myToken = null, joined = false, myPin = null, myName = null, myScore = 0, qTimer = null;

function show(id) {
  VIEWS.forEach(v => $(v).classList.toggle('hidden', v !== id));
  if (id === 'v-question') $(id).style.display = 'flex';
}

// pin from ?pin=123456
const qp = new URLSearchParams(location.search).get('pin');
if (qp) $('pin').value = qp.replace(/\D/g, '').slice(0, 6);
$('pin').addEventListener('input', e => e.target.value = e.target.value.replace(/\D/g, ''));

function join() {
  $('joinErr').textContent = '';
  const pin = $('pin').value.trim(), name = $('name').value.trim();
  if (pin.length !== 6) return $('joinErr').textContent = 'PIN 6 haneli olmalı.';
  if (!name) return $('joinErr').textContent = 'Takma ad yaz.';
  $('joinBtn').disabled = true;
  socket.emit('player:join', { pin, name, token: getTok(pin, name) }, (res) => {
    $('joinBtn').disabled = false;
    if (!res.ok) return $('joinErr').textContent = res.error;
    joined = true; myPin = pin; myName = res.name; myToken = res.token; if (res.token) setTok(pin, res.name, res.token);
    $('lobbyName').textContent = res.name;
    $('lobbyPin').textContent = pin;
    show('v-lobby');
  });
}
$('joinBtn').onclick = join;
$('name').addEventListener('keydown', e => { if (e.key === 'Enter') join(); });
$('pin').addEventListener('keydown', e => { if (e.key === 'Enter') $('name').focus(); });

const pAudio = $('qAudio');
function stopPlayerAudio() {
  try { pAudio.pause(); } catch (e) {}
  pAudio.removeAttribute('src'); try { pAudio.load(); } catch (e) {}
  $('audioBtn').classList.add('hidden');
}
function startPlayerAudio(q) {
  stopPlayerAudio();
  if (!q.audio || !q.audioUrl) return;
  pAudio.src = q.audioUrl;
  const p = pAudio.play();
  if (p && p.catch) p.catch(() => { $('audioBtn').classList.remove('hidden'); });
}
$('audioBtn').onclick = () => { pAudio.play().then(() => $('audioBtn').classList.add('hidden')).catch(() => {}); };

socket.on('question:start', (q) => {
  startPlayerAudio(q);
  myScore = myScore || 0;
  $('qNum').textContent = `Soru ${q.index + 1}/${q.total}`;
  $('qScore').textContent = `${myScore} puan`;
  const img = $('qImg');
  if (q.image && q.imageUrl) { img.src = q.imageUrl; img.classList.remove('hidden'); }
  else { img.classList.add('hidden'); img.removeAttribute('src'); }
  const box = $('answers');
  box.innerHTML = '';
  box.className = 'answers n' + q.count;
  for (let i = 0; i < q.count; i++) {
    const b = document.createElement('button');
    b.className = 'ans opt' + i;
    b.textContent = SHAPES[i];
    b.setAttribute('aria-label', 'Seçenek ' + (i + 1));
    b.onclick = () => {
      socket.emit('player:answer', i);
      show('v-wait');
    };
    box.appendChild(b);
  }
  const fill = $('timerFill');
  fill.style.transition = 'none';
  fill.style.transform = 'scaleX(1)';
  void fill.offsetWidth;
  fill.style.transition = `transform ${q.time}s linear`;
  fill.style.transform = 'scaleX(0)';
  show('v-question');
});

socket.on('answer:ack', (a) => {
  myScore = a.score;
  // instant feedback
  setFeedback(a.correct, a.points, a.streak, null);
  show('v-result');
});

function setFeedback(ok, points, streak, extra) {
  const fb = $('fb');
  fb.className = 'fb ' + (ok ? 'ok' : 'bad');
  $('fbTitle').textContent = ok ? 'Doğru! 🎉' : 'Yanlış 😕';
  $('fbPts').textContent = ok ? `+${points}` : '+0';
  $('fbInfo').textContent = ok && streak > 1 ? `🔥 ${streak} seri doğru!` : '';
  if (extra) $('fbInfo').textContent = extra;
}

socket.on('question:end', (r) => {
  stopPlayerAudio();
  myScore = r.score;
  const fb = $('fb');
  const rankTxt = `Sıran: ${r.rank}. / ${r.total}  •  Toplam: ${r.score} puan`;
  if (!r.answered) {
    fb.className = 'fb neutral';
    $('fbTitle').textContent = 'Süre doldu ⏰';
    $('fbPts').textContent = '+0';
    $('fbInfo').textContent = rankTxt;
  } else {
    setFeedback(r.wasCorrect, r.points, r.streak, rankTxt);
  }
  show('v-result');
});

socket.on('game:final', (r) => {
  stopPlayerAudio();
  $('finalRank').textContent = r.rank === 1 ? '🥇 1. oldun!' : `${r.rank}. sıra`;
  $('finalScore').textContent = `${r.score} puan • ${r.total} oyuncu içinde`;
  show('v-final');
});

socket.on('game:ended', ({ reason }) => {
  stopPlayerAudio();
  if (!joined) return;
  const msgs = {
    'host-left': 'Host oyundan ayrıldı.',
    'host-ended': 'Host oyunu bitirdi.',
    'host-restart': 'Host oyunu yeniden başlattı.',
    kicked: 'Host seni oyundan çıkardı.',
  };
  $('endedMsg').textContent = msgs[reason] || '';
  clearToks(myPin);
  joined = false;
  show('v-ended');
});

socket.on('connect_error', (e) => {
  const m = e && e.message === 'too many connections' ? 'Sunucu dolu (çok fazla bağlantı). Biraz sonra tekrar dene.' : 'Sunucuya bağlanılamadı, yeniden deneniyor…';
  $('joinErr').textContent = m;
});
socket.on('disconnect', () => {
  if (joined) { $('reconn').classList.remove('hidden'); }
});
// socket.io reconnects automatically; rejoin the same game with the same nickname (score is kept)
socket.on('connect', () => {
  if (!joined || !myPin) return;
  socket.emit('player:join', { pin: myPin, name: myName, token: myToken }, (res) => {
    $('reconn').classList.add('hidden');
    if (!res.ok) {
      joined = false;
      $('endedMsg').textContent = 'Oyuna yeniden bağlanılamadı: ' + res.error;
      show('v-ended');
    } else if (res.rejoined) { myScore = res.score; show('v-wait'); }
  });
});
