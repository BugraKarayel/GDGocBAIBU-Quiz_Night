const socket = io();
const $ = (id) => document.getElementById(id);
const SHAPES = ['▲', '◆', '●', '■'];
const VIEWS = ['v-list', 'v-edit', 'v-lobby', 'v-question', 'v-lb', 'v-final'];
let authed = false, quizzes = [], editing = null, cdTimer = null, joinBase = location.origin, phase = 'idle';

function show(id) { ['v-auth', ...VIEWS].forEach(v => $(v).classList.toggle('hidden', v !== id)); }
function flash(msg) { $('err').textContent = msg || ''; if (msg) setTimeout(() => { if ($('err').textContent === msg) $('err').textContent = ''; }, 5000); }
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

// LAN-friendly join URL
fetch('/api/info').then(r => r.json()).then(i => {
  if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && i.ips.length) joinBase = `http://${i.ips[0]}:${location.port || 80}`;
}).catch(() => {});

// ---------- quiz list ----------
function loadList() {
  socket.emit('quiz:list', null, (list) => { quizzes = list || []; renderList(); });
}
function renderList() {
  const box = $('quizzes');
  box.innerHTML = '';
  if (!quizzes.length) box.appendChild(el('p', 'muted', 'Henüz quiz yok. "Yeni Quiz" ile başla.'));
  quizzes.forEach(q => {
    const item = el('div', 'quizitem');
    const info = el('div');
    info.appendChild(el('strong', null, q.title));
    info.appendChild(el('div', 'muted', `${q.count} soru` + (q.images ? ` · ${q.images} görsel` : '')));
    const btns = el('div', 'row');
    const play = el('button', null, '▶ Oyunu Başlat'); play.onclick = () => createGame(q.id);
    const edit = el('button', 'secondary', 'Düzenle'); edit.onclick = () => fetchQuiz(q.id, openEditor);
    const dl = el('button', 'secondary', 'İndir'); dl.title = 'Quizi (görselleriyle) JSON olarak indir'; dl.onclick = () => fetchQuiz(q.id, downloadQuiz);
    const del = el('button', 'danger', 'Sil');
    del.onclick = () => { if (confirm(`"${q.title}" silinsin mi?`)) socket.emit('quiz:delete', q.id, loadList); };
    btns.append(play, edit, dl, del);
    item.append(info, btns);
    box.appendChild(item);
  });
}
$('newQuiz').onclick = () => openEditor(null);
function fetchQuiz(id, fn) {
  socket.emit('quiz:get', id, (q) => { if (q) fn(q); else flash('Quiz alınamadı.'); });
}
function downloadQuiz(q) {
  const blob = new Blob([JSON.stringify(q)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (q.title.replace(/[^\w\-ığüşöçİĞÜŞÖÇ ]+/g, '').trim() || 'quiz') + '.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('importQuiz').onclick = () => $('importFile').click();
$('importFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (f.size > 26 * 1024 * 1024) return flash('Dosya çok büyük (en fazla ~25 MB).');
  let data;
  try { data = JSON.parse(await f.text()); } catch (err) { return flash('Geçersiz JSON dosyası.'); }
  const arr = (Array.isArray(data) ? data : [data]).filter(x => x && typeof x === 'object');
  if (!arr.length) return flash('Dosyada quiz bulunamadı.');
  let ok = 0, fail = '';
  for (const q of arr) {
    const qs = Array.isArray(q.questions) ? q.questions.map(x => (x && typeof x === 'object') ? { ...x } : x) : null;
    const srcs = qs ? qs.map(x => ({ imgNew: true })) : [];
    const res = qs ? await saveWithImages({ ...q, questions: qs }, srcs) : { ok: false, error: 'Geçersiz quiz.' };
    if (res && res.ok) ok++; else fail = (res && res.error) || 'Kaydedilemedi.';
  }
  flash(fail ? `${ok} quiz yüklendi. Hata: ${fail}` : `${ok} quiz yüklendi.`);
  loadList();
};

// ---------- image helpers ----------
const MAX_IMG = 1000000; // chars of data URL after compression (~1 MB)
function readAsDataURL(f) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(f); }); }
async function processImage(file) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error('Desteklenmeyen dosya türü (PNG, JPEG, WEBP veya GIF).');
  const orig = await readAsDataURL(file);
  if (file.type === 'image/gif' && orig.length <= MAX_IMG) return orig;
  if (file.type === 'image/gif') throw new Error('GIF çok büyük (en fazla ~1 MB).');
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('Görsel okunamadı.')); img.src = orig; });
  const k = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  for (const qual of [0.8, 0.65, 0.5]) {
    const out = c.toDataURL('image/jpeg', qual);
    if (out.length <= MAX_IMG) return out;
  }
  throw new Error('Görsel sıkıştırmadan sonra bile 1 MB üzerinde. Daha küçük bir görsel seç.');
}

// ---------- editor ----------
function blankQ() { return { text: '', options: ['', '', '', ''], correct: 0, time: 20, points: 1000 }; }
function openEditor(q) {
  editing = q ? JSON.parse(JSON.stringify(q)) : { title: '', questions: [blankQ()] };
  editing.questions.forEach((x, i) => { while (x.options.length < 4) x.options.push(''); if (x.image && q) x.orig = i; });
  $('qzTitle').value = editing.title;
  renderEditor();
  show('v-edit');
}
function syncEditor() {
  editing.title = $('qzTitle').value;
  document.querySelectorAll('.qedit').forEach((box, i) => {
    const q = editing.questions[i];
    q.text = box.querySelector('.qt').value;
    q.time = parseInt(box.querySelector('.tm').value, 10) || 20;
    const pv = box.querySelector('.pt').value.trim();
    q.points = pv === '' ? 1000 : Math.max(0, Math.round(Number(pv)) || 0);
    box.querySelectorAll('.ot').forEach((inp, j) => q.options[j] = inp.value);
    const r = box.querySelector('input[type=radio]:checked');
    q.correct = r ? Number(r.value) : 0;
  });
}
function renderEditor() {
  const list = $('qlist');
  list.innerHTML = '';
  editing.questions.forEach((q, i) => {
    const box = el('div', 'qedit');
    const head = el('div', 'row');
    head.appendChild(el('strong', 'grow', `Soru ${i + 1}`));
    const tl = el('span', 'muted', 'Süre (sn):');
    const tm = el('select', 'tm'); tm.style.width = 'auto';
    [5, 10, 15, 20, 30, 45, 60, 90, 120].forEach(t => { const o = el('option', null, t); o.value = t; if (t === q.time) o.selected = true; tm.appendChild(o); });
    if (![5, 10, 15, 20, 30, 45, 60, 90, 120].includes(q.time)) { const o = el('option', null, q.time); o.value = q.time; o.selected = true; tm.appendChild(o); }
    const del = el('button', 'danger', '✕'); del.title = 'Soruyu sil';
    del.onclick = () => { syncEditor(); if (editing.questions.length > 1) { editing.questions.splice(i, 1); renderEditor(); } else flash('En az bir soru olmalı.'); };
    const pl = el('span', 'muted', 'Puan:');
    const pt = el('input', 'pt'); pt.type = 'number'; pt.min = 0; pt.max = 100000; pt.step = 100; pt.style.width = '100px'; pt.value = q.points === undefined ? 1000 : q.points; pt.title = 'Bu sorunun azami puanı (0 = puansız)';
    head.append(tl, tm, pl, pt, del);
    box.appendChild(head);
    const qt = el('input', 'qt'); qt.placeholder = 'Soru metni'; qt.maxLength = 200; qt.value = q.text; qt.style.marginTop = '8px';
    box.appendChild(qt);
    const ir = el('div', 'imgrow');
    const fi = document.createElement('input'); fi.type = 'file'; fi.accept = 'image/png,image/jpeg,image/webp,image/gif'; fi.className = 'hidden';
    const add = el('button', 'secondary', q.image ? 'Görseli değiştir' : 'Görsel ekle'); add.type = 'button';
    add.onclick = () => fi.click();
    ir.append(add, fi);
    if (q.image) {
      const th = el('img', 'thumb'); th.src = q.image; th.alt = 'Önizleme';
      const rm = el('button', 'danger', 'Kaldır'); rm.type = 'button';
      rm.onclick = () => { syncEditor(); delete q.image; renderEditor(); };
      ir.append(th, rm);
    }
    fi.onchange = async () => {
      const f = fi.files[0]; if (!f) return;
      try { const d = await processImage(f); syncEditor(); q.image = d; q.imgNew = true; renderEditor(); flash(''); }
      catch (err) { flash(`Soru ${i + 1}: ${err.message}`); fi.value = ''; }
    };
    box.appendChild(ir);
    q.options.forEach((o, j) => {
      const r = el('div', 'optrow');
      const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'c' + i; radio.value = j; radio.checked = q.correct === j; radio.title = 'Doğru cevap';
      const sh = el('span', 'shape opt' + j, SHAPES[j]);
      const inp = el('input', 'ot'); inp.maxLength = 100; inp.value = o; inp.placeholder = j < 2 ? `Seçenek ${j + 1} (zorunlu)` : `Seçenek ${j + 1} (isteğe bağlı)`;
      r.append(radio, sh, inp);
      box.appendChild(r);
    });
    box.appendChild(el('div', 'muted', 'Doğru cevabı soldaki daireyle işaretle. Boş seçenekler yok sayılır.'));
    list.appendChild(box);
  });
}
$('addQ').onclick = () => { syncEditor(); editing.questions.push(blankQ()); renderEditor(); };
$('cancelEdit').onclick = () => show('v-list');
$('saveQuiz').onclick = () => {
  syncEditor();
  const clean = { id: editing.id, title: editing.title.trim(), questions: [] };
  if (!clean.title) return flash('Quiz başlığı gerekli.');
  for (let i = 0; i < editing.questions.length; i++) {
    const q = editing.questions[i];
    // drop empty options but keep the correct index pointing at the same option
    const opts = [], map = {};
    q.options.forEach((o, j) => { if (o.trim()) { map[j] = opts.length; opts.push(o.trim()); } });
    if (!q.text.trim()) return flash(`Soru ${i + 1}: soru metni boş.`);
    if (opts.length < 2) return flash(`Soru ${i + 1}: en az 2 seçenek gerekli.`);
    if (!(q.correct in map)) return flash(`Soru ${i + 1}: doğru cevap boş bir seçenek.`);
    const item = { text: q.text.trim(), options: opts, correct: map[q.correct], time: q.time, points: q.points === undefined ? 1000 : q.points };
    if (q.image) item.image = q.image;
    clean.questions.push(item);
  }
  const flat = editing.questions.map(q => ({ image: q.image, imgNew: q.imgNew, orig: q.orig }));
  saveWithImages(clean, flat).then((res) => {
    if (!res.ok) return flash(res.error);
    flash('');
    show('v-list'); loadList();
  });
};
// small packets only: upload each new image separately (quiz:image), then save the quiz with references
async function saveWithImages(clean, srcs) {
  for (let i = 0; i < clean.questions.length; i++) {
    const s = srcs[i], item = clean.questions[i];
    if (!item.image) continue;
    if (!s.imgNew && s.orig !== undefined) { item.image = 'keep:' + s.orig; continue; }
    const up = await new Promise(r => socket.emit('quiz:image', item.image, r));
    if (!up || !up.ok) return { ok: false, error: `Soru ${i + 1}: ` + ((up && up.error) || 'görsel yüklenemedi.') };
    item.image = 'ref:' + up.ref;
  }
  return new Promise(r => socket.emit('quiz:save', clean, r));
}

// ---------- game ----------
function createGame(id) {
  socket.emit('game:create', id, (res) => {
    if (!res.ok) return flash(res.error);
    phase = 'lobby';
    $('lobbyTitle').textContent = res.title;
    $('pin').textContent = res.pin;
    $('joinUrl').textContent = joinBase.replace(/^https?:\/\//, '');
    lobbyNames.clear(); renderLobby(0);
    $('startBtn').disabled = true;
    show('v-lobby');
  });
}
const lobbyNames = new Set();
function renderLobby(count) {
  $('pcount').textContent = count;
  $('startBtn').disabled = count === 0;
  const box = $('players'); box.innerHTML = '';
  [...lobbyNames].forEach(n => {
    const p = el('span', 'pill', n);
    if (phase === 'lobby') { p.style.cursor = 'pointer'; p.title = 'Çıkarmak için tıkla'; p.onclick = () => socket.emit('player:kick', n); }
    box.appendChild(p);
  });
}
socket.on('lobby:update', (d) => {
  d.removed.forEach(n => lobbyNames.delete(n));
  d.added.forEach(n => lobbyNames.add(n));
  renderLobby(d.count);
});
$('startBtn').onclick = () => socket.emit('game:start');
$('cancelGame').onclick = () => { socket.emit('game:end'); phase = 'idle'; show('v-list'); };
$('nextBtn').onclick = () => socket.emit('game:next');
$('lbNext').onclick = () => socket.emit('game:next');
$('again').onclick = () => { phase = 'idle'; show('v-list'); };
socket.on('error:msg', flash);

socket.on('question:start', (q) => {
  phase = 'question';
  $('hqNum').textContent = `Soru ${q.index + 1}/${q.total}`;
  $('hqText').textContent = q.text;
  const hi = $('hqImg');
  if (q.image && q.imageUrl) { hi.src = q.imageUrl; hi.classList.remove('hidden'); }
  else { hi.classList.add('hidden'); hi.removeAttribute('src'); }
  $('answered').textContent = '0';
  $('barsBox').classList.add('hidden');
  const box = $('hqOpts'); box.innerHTML = '';
  q.options.forEach((o, i) => {
    const d = el('div', 'hopt opt' + i);
    d.append(el('span', 'shape', SHAPES[i]), el('span', null, o));
    box.appendChild(d);
  });
  box.classList.remove('hidden');
  $('nextBtn').textContent = 'Soruyu Bitir';
  const end = Date.now() + q.time * 1000;
  clearInterval(cdTimer);
  const tick = () => { const s = Math.max(0, Math.ceil((end - Date.now()) / 1000)); $('cd').textContent = s; if (s <= 0) clearInterval(cdTimer); };
  tick(); cdTimer = setInterval(tick, 200);
  show('v-question');
});
socket.on('question:progress', (p) => { $('answered').textContent = `${p.answered}/${p.total}`; });

socket.on('question:results', (r) => {
  phase = 'results';
  clearInterval(cdTimer);
  $('cd').textContent = '';
  const max = Math.max(1, ...r.distribution);
  const bars = $('bars'); bars.innerHTML = '';
  r.options.forEach((o, i) => {
    const b = el('div', 'bar' + (i === r.correct ? '' : ' dim'));
    b.appendChild(el('div', null)); // spacer for count
    b.firstChild.style.cssText = 'display:none';
    const cnt = el('span', null, r.distribution[i]);
    const col = el('div', 'opt' + i); col.style.height = (r.distribution[i] / max * 150) + 'px';
    b.append(cnt, col, el('span', 'shape', SHAPES[i]));
    bars.appendChild(b);
  });
  document.querySelectorAll('#hqOpts .hopt').forEach((d, i) => d.classList.toggle('dim', i !== r.correct));
  document.querySelectorAll('#hqOpts .hopt')[r.correct].classList.add('right');
  $('barsBox').classList.remove('hidden');
  $('nextBtn').textContent = 'Sıralamayı Göster';
});

socket.on('leaderboard', (d) => {
  phase = 'lb';
  const ol = $('lb'); ol.innerHTML = '';
  d.top.forEach(p => { const li = el('li'); li.append(el('span', null, `${p.rank}. ${p.name}`), el('span', null, `${p.score}`)); ol.appendChild(li); });
  $('lbNext').textContent = d.last ? 'Podyumu Göster' : 'Sonraki Soru';
  show('v-lb');
});

socket.on('game:final', (d) => {
  phase = 'final';
  const pod = $('podium'); pod.innerHTML = '';
  [[1, 'p2'], [0, 'p1'], [2, 'p3']].forEach(([idx, cls]) => {
    const p = d.ranking[idx]; if (!p) return;
    const w = el('div', 'pod ' + cls);
    w.append(el('div', 'nm', p.name), el('div', 'muted', p.score + ' puan'), el('div', 'block', String(idx + 1)));
    pod.appendChild(w);
  });
  const rest = $('rest'); rest.innerHTML = '';
  d.ranking.slice(3).forEach(p => { const li = el('li'); li.append(el('span', null, `${p.rank}. ${p.name}`), el('span', null, p.score)); rest.appendChild(li); });
  show('v-final');
});

socket.on('game:ended', () => { phase = 'idle'; clearInterval(cdTimer); flash('Oyun sona erdi.'); show('v-list'); });
socket.on('disconnect', () => flash('Sunucu bağlantısı koptu. Sayfayı yenile.'));
function pwGet() { try { return sessionStorage.getItem('qn-host-pw') || ''; } catch (e) { return ''; } }
function pwSet(v) { try { if (v) sessionStorage.setItem('qn-host-pw', v); else sessionStorage.removeItem('qn-host-pw'); } catch (e) {} }
function authenticate(pw, manual) {
  socket.emit('host:auth', pw, (res) => {
    if (res && res.ok) {
      authed = true; pwSet(pw); flash('');
      if (phase === 'idle') { show('v-list'); loadList(); }
    } else {
      authed = false; pwSet('');
      if (phase === 'idle') show('v-auth');
      if (manual || (res && res.error && pw)) flash(res && res.error || 'Giriş başarısız.');
      else if (res && res.error && !pw && !/Parola yanlış/.test(res.error)) flash(res.error);
    }
  });
}
$('authBtn').onclick = () => authenticate($('hostPw').value, true);
$('hostPw').addEventListener('keydown', e => { if (e.key === 'Enter') authenticate($('hostPw').value, true); });
socket.on('connect', () => { flash(''); authenticate(pwGet(), false); });
