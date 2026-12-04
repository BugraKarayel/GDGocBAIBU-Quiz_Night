const socket = io();
const $ = (id) => document.getElementById(id);
const SHAPES = ['▲', '◆', '●', '■'];
const tokKey = (pin, name) => 'qn:' + pin + ':' + name.toLocaleLowerCase('tr');
const getTok = (pin, name) => { try { return localStorage.getItem(tokKey(pin, name)) || undefined; } catch (e) { return undefined; } };
const setTok = (pin, name, t) => { try { localStorage.setItem(tokKey(pin, name), t); } catch (e) {} };
const clearToks = (pin) => { try { Object.keys(localStorage).filter(k => k.startsWith('qn:' + pin + ':')).forEach(k => localStorage.removeItem(k)); } catch (e) {} };
document.querySelectorAll('.reload').forEach(b => b.onclick = () => location.reload());
const VIEWS = ['v-join', 'v-lobby', 'v-section', 'v-question', 'v-wait', 'v-result', 'v-final', 'v-ended'];
let myToken = null, joined = false, myPin = null, myName = null, myScore = 0, qTimer = null;

function show(id) {
  VIEWS.forEach(v => $(v).classList.toggle('hidden', v !== id));
  $('conn').classList.toggle('hidden', id !== 'v-join');
  document.body.classList.toggle('inq', id === 'v-question' || id === 'v-result');
}

// pin from ?pin=123456
const qp = new URLSearchParams(location.search).get('pin');
if (qp) $('pin').value = qp.replace(/\D/g, '').slice(0, 6);
let joining = false;
// the real <input id="pin"> stays (keyboard, paste, autofill, screen readers); the six boxes only mirror its value
function renderJoin() {
  const v = $('pin').value;
  document.querySelectorAll('.pinboxes b').forEach((b, i) => {
    b.textContent = v[i] || '';
    b.classList.toggle('cur', i === Math.min(v.length, 5));
  });
  const n = $('name').value.trim();
  $('nameCount').textContent = $('name').value.length + ' / 16';
  const ready = v.length === 6 && n.length > 0;
  $('joinBtn').disabled = !ready || joining;
  $('joinHint').classList.toggle('ready', ready);
}
$('pin').addEventListener('input', e => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); renderJoin(); });
$('name').addEventListener('input', renderJoin);
renderJoin();
function setConn(ok, txt) { $('conn').classList.toggle('ok', ok); $('conn').classList.toggle('bad', !ok); $('connTxt').textContent = txt; }

function join() {
  $('joinErr').textContent = '';
  const pin = $('pin').value.trim(), name = $('name').value.trim();
  if (pin.length !== 6) return $('joinErr').textContent = 'PIN 6 haneli olmalı.';
  if (!name) return $('joinErr').textContent = 'Takma ad yaz.';
  joining = true; renderJoin();
  socket.emit('player:join', { pin, name, token: getTok(pin, name) }, (res) => {
    joining = false; renderJoin();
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

let curImgMemorize = false, myChoiceText = '', myTyped = '', curType = 'choice';
const isTyped = (t) => t === 'estimate' || t === 'text';
function buildAnswers(q) {
  const box = $('answers');
  box.innerHTML = '';
  box.className = 'answers n' + q.count;
  for (let i = 0; i < q.count; i++) {
    const b = document.createElement('button');
    b.className = 'ans opt' + i;
    const sh = document.createElement('span'); sh.className = 'ashape'; sh.textContent = SHAPES[i];
    const tx = document.createElement('span'); tx.className = 'atext'; tx.textContent = (q.options && q.options[i]) || '';
    b.append(sh, tx);
    b.setAttribute('aria-label', 'Seçenek ' + (i + 1) + ': ' + tx.textContent);
    b.onclick = () => {
      myChoiceText = tx.textContent;
      socket.emit('player:answer', i);
      waitAnswered();
    };
    box.appendChild(b);
  }
}
function showWait(title, msg) { $('waitTitle').textContent = title; $('waitMsg').textContent = msg; show('v-wait'); }
function waitAnswered() {
  showWait('Cevabın alındı', (myTyped || (myChoiceText ? 'Seçtiğin: ' + myChoiceText + '. ' : '')) + 'Süre bitince host cevabı açıklayacak...');
}
// typed question types (estimate / text): one input + Gönder, one submission per question
let typedSent = false;
function setupTyped(q) {
  curType = q.type;
  typedSent = false;
  const inp = $('typedInput');
  inp.value = ''; inp.disabled = false;
  $('typedSend').disabled = false;
  $('typedErr').textContent = '';
  if (q.type === 'estimate') {
    inp.setAttribute('inputmode', 'decimal'); inp.maxLength = 20; inp.placeholder = '0';
    $('typedLabel').textContent = 'Sayı tahminin';
  } else {
    inp.setAttribute('inputmode', 'text'); inp.maxLength = 80; inp.placeholder = 'Cevabını yaz';
    $('typedLabel').textContent = 'Cevabın';
  }
  const u = $('typedUnit');
  u.textContent = q.type === 'estimate' ? (q.unit || '') : '';
  u.classList.toggle('hidden', !u.textContent);
}
function openAnswerUi(q) {
  const typed = isTyped(q.type);
  $('typed').classList.toggle('hidden', !typed);
  if (typed) { $('answers').innerHTML = ''; $('answers').classList.add('hidden'); setupTyped(q); }
  else { curType = 'choice'; buildAnswers(q); $('answers').classList.remove('hidden'); }
}
$('typed').addEventListener('submit', (e) => {
  e.preventDefault();
  if (typedSent) return;
  const v = $('typedInput').value.trim();
  if (!v) { $('typedErr').textContent = curType === 'estimate' ? 'Bir sayı yaz.' : 'Cevabını yaz.'; return; }
  typedSent = true; $('typedErr').textContent = '';
  $('typedSend').disabled = true; $('typedInput').disabled = true;
  socket.emit('player:answer', v);
});
// progress bar follows the server clock; stays frozen while the host pauses
function setTimerBar(t) {
  const fill = $('timerFill');
  const frac = Math.max(0, Math.min(1, t.remainingMs / t.totalMs));
  fill.style.transition = 'none';
  fill.style.transform = 'scaleX(' + frac + ')';
  void fill.offsetWidth;
  if (!t.paused && t.remainingMs > 0) {
    fill.style.transition = 'transform ' + (t.remainingMs / 1000) + 's linear';
    fill.style.transform = 'scaleX(0)';
  }
  $('pauseNote').classList.toggle('hidden', !t.paused);
}
function openQuestionUi(q) {
  $('qMem').classList.add('hidden');
  if (curImgMemorize) { $('qImg').classList.add('hidden'); $('qImg').removeAttribute('src'); }
  openAnswerUi(q);
  setTimerBar(q);
}
socket.on('question:start', (q) => {
  startPlayerAudio(q);
  myScore = myScore || 0;
  myChoiceText = ''; myTyped = '';
  $('qNum').textContent = 'Soru ' + (q.index + 1) + ' / ' + q.total;
  $('qScore').textContent = myScore + ' puan';
  const dp = $('qDisplay');
  if (q.display) { dp.textContent = q.display; dp.classList.remove('hidden'); } else { dp.textContent = ''; dp.classList.add('hidden'); }
  $('qHint').classList.add('hidden'); $('qHint').textContent = '';
  const img = $('qImg');
  if (q.image && q.imageUrl) { img.src = q.imageUrl; img.classList.remove('hidden'); }
  else { img.classList.add('hidden'); img.removeAttribute('src'); }
  curImgMemorize = !!q.memorize;
  img.classList.toggle('memimg', curImgMemorize); // memory round: show the photo as large as the screen allows
  clearInterval(qTimer);
  if (q.memorize) {
    // memory round: image shown, answers closed until the memorize time is over
    $('answers').innerHTML = ''; $('answers').classList.add('hidden'); $('typed').classList.add('hidden');
    const fill = $('timerFill'); fill.style.transition = 'none'; fill.style.transform = 'scaleX(1)'; void fill.offsetWidth;
    fill.style.transition = 'transform ' + q.memorize + 's linear'; fill.style.transform = 'scaleX(0)';
    $('pauseNote').classList.add('hidden');
    const mm = $('qMem'); mm.classList.remove('hidden');
    const end = Date.now() + q.memorize * 1000;
    const tick = () => { const s = Math.max(0, Math.ceil((end - Date.now()) / 1000)); mm.textContent = 'Görseli aklında tut! ' + s; if (s <= 0) clearInterval(qTimer); };
    tick(); qTimer = setInterval(tick, 250);
  } else {
    $('qMem').classList.add('hidden');
    openAnswerUi(q);
    setTimerBar(q);
  }
  show('v-question');
});
socket.on('question:open', (q) => { clearInterval(qTimer); openQuestionUi(q); show('v-question'); });
socket.on('timer:sync', (t) => { if (!$('v-question').classList.contains('hidden')) setTimerBar(t); });
socket.on('question:hint', (h) => {
  const e = $('qHint'); e.textContent = h.text; e.classList.remove('hidden');
});
socket.on('question:locked', () => {
  clearInterval(qTimer); stopPlayerAudio();
  showWait('Süre doldu', 'Cevap host tarafından açıklanacak...');
});
socket.on('section:card', (c) => {
  stopPlayerAudio();
  $('secTitle').textContent = c.title;
  show('v-section');
});

socket.on('answer:ack', (a) => {
  if (a && a.ok === false) { // invalid input (e.g. not a number): the player can fix it and send again
    typedSent = false;
    $('typedInput').disabled = false; $('typedSend').disabled = false;
    $('typedErr').textContent = a.error || 'Gönderilemedi.';
    $('typedInput').focus();
    return;
  }
  if (a && (a.type === 'estimate' || a.type === 'text') && a.text) {
    myTyped = (a.type === 'estimate' ? 'Tahminin: ' : 'Cevabın: ') + a.text + '. ';
    try { $('typedInput').blur(); } catch (e) {}
  }
  waitAnswered();
});

function setFeedback(ok, points, streak, extra) {
  const fb = $('fb');
  fb.className = 'fb ' + (ok ? 'ok' : 'bad');
  $('fbTitle').textContent = ok ? 'Doğru!' : 'Yanlış';
  $('fbPts').textContent = ok ? `+${points}` : '+0';
  $('fbInfo').textContent = ok && streak > 1 ? `${streak} seri doğru` : '';
  if (extra) $('fbInfo').textContent = extra;
}

function renderPlb(r) {
  const ol = $('plb'); ol.innerHTML = '';
  const row = (rank, name, score, me, gap) => {
    const li = document.createElement('li');
    if (me) li.className = 'me';
    if (gap) li.classList.add('gap');
    const a = document.createElement('span'); a.textContent = (gap ? '… ' : '') + rank + '. ' + (me ? 'Sen' : name);
    const b = document.createElement('span'); b.textContent = score;
    li.append(a, b); ol.appendChild(li);
  };
  const top = r.top || [];
  top.forEach(p => row(p.rank, p.name, p.score, p.rank === r.rank, false));
  if (r.rank > top.length && top.length) row(r.rank, myName, r.score, true, r.rank > top.length + 1);
}

socket.on('question:end', (r) => {
  stopPlayerAudio();
  myScore = r.score;
  const fb = $('fb');
  const info = (r.correctText ? 'Doğru cevap: ' + r.correctText : '');
  if (!r.answered) {
    fb.className = 'fb neutral';
    $('fbTitle').textContent = 'Süre doldu';
    $('fbPts').textContent = '+0';
    $('fbInfo').textContent = info;
  } else if (r.type === 'estimate') {
    const ok = r.points > 0;
    fb.className = 'fb ' + (ok ? 'ok' : 'bad');
    $('fbTitle').textContent = r.closest ? 'En yakın sendin!' : r.wasCorrect ? 'Harika tahmin!' : ok ? 'Fena değil' : 'Uzak kaldı';
    $('fbPts').textContent = '+' + r.points;
    $('fbInfo').textContent = 'Tahminin: ' + r.myText + '. ' + info + '. Fark: ' + r.diff + (r.wasCorrect && r.streak > 1 ? '. ' + r.streak + ' seri' : '');
  } else if (r.type === 'text') {
    setFeedback(r.wasCorrect, r.points, r.streak, 'Cevabın: ' + r.myText + '. ' + info + (r.wasCorrect && r.streak > 1 ? '. ' + r.streak + ' seri doğru' : ''));
  } else {
    setFeedback(r.wasCorrect, r.points, r.streak, info + (r.wasCorrect && r.streak > 1 ? `. ${r.streak} seri doğru` : ''));
  }
  $('fbRank').textContent = `Sıran ${r.rank} / ${r.total}. Toplam ${r.score} puan`;
  renderPlb(r);
  show('v-result');
});

socket.on('game:final', (r) => {
  stopPlayerAudio();
  $('finalRank').textContent = r.rank === 1 ? '1. oldun!' : `${r.rank}. sıra`;
  $('finalScore').textContent = `${r.score} puan, ${r.total} oyuncu içinde`;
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
  $('joinErr').textContent = m; setConn(false, 'Bağlantı yok');
});
socket.on('disconnect', () => {
  setConn(false, 'Bağlantı koptu'); if (joined) { $('reconn').classList.remove('hidden'); }
});
// socket.io reconnects automatically; rejoin the same game with the same nickname (score is kept)
socket.on('connect', () => {
  setConn(true, 'Sunucuya bağlı');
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
