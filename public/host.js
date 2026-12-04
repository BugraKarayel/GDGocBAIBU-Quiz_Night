const socket = io();
const $ = (id) => document.getElementById(id);
const SHAPES = ['▲', '◆', '●', '■'];
const VIEWS = ['v-list', 'v-edit', 'v-lobby', 'v-section', 'v-question', 'v-final'];
let hostKey = '', gamePin = '';
const GAME_KEY = 'qn-host-game';
function gameSave() { try { if (gamePin) sessionStorage.setItem(GAME_KEY, JSON.stringify({ pin: gamePin, hostKey })); else sessionStorage.removeItem(GAME_KEY); } catch (e) {} }
function gameLoad() { try { return JSON.parse(sessionStorage.getItem(GAME_KEY) || 'null'); } catch (e) { return null; } }
let authed = false, quizzes = [], editing = null, cdTimer = null, joinBase = location.origin, phase = 'idle';

function show(id) { ['v-auth', ...VIEWS].forEach(v => $(v).classList.toggle('hidden', v !== id)); if (id !== 'v-question') document.body.classList.remove('hres'); document.body.classList.toggle('ingame', ['v-lobby', 'v-section', 'v-question', 'v-final'].includes(id)); }
function flash(msg) { $('err').textContent = msg || ''; if (msg) setTimeout(() => { if ($('err').textContent === msg) $('err').textContent = ''; }, 5000); }
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

// QR code for the join URL (SVG, dark modules on paper with quiet zone)
function renderQr(pin) {
  const box = $('qr'); if (!box || typeof qrcode !== 'function') return;
  try {
    const qr = qrcode(0, 'M'); qr.addData(joinBase + '/?pin=' + pin); qr.make();
    const n = qr.getModuleCount(), q = 2;
    let d = '';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) d += 'M' + (x + q) + ' ' + (y + q) + 'h1v1h-1z';
    const sz = n + q * 2;
    box.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + sz + ' ' + sz + '" shape-rendering="crispEdges"><rect width="' + sz + '" height="' + sz + '" fill="#FFF6E8"/><path d="' + d + '" fill="#1C0F2B"/></svg>';
  } catch (e) { box.innerHTML = ''; }
}

// LAN-friendly join URL
fetch('/api/info').then(r => r.json()).then(i => {
  if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && i.ips.length) { joinBase = `http://${i.ips[0]}:${location.port || 80}`; if (gamePin && phase === 'lobby') { $('joinUrl').textContent = joinBase.replace(/^https?:\/\//, ''); renderQr(gamePin); } }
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
    info.appendChild(el('div', 'muted', `${q.count} soru` + (q.images ? ` · ${q.images} görsel` : '') + (q.audios ? ` · ${q.audios} ses` : '')));
    const btns = el('div', 'row');
    const play = el('button', null, '▶ Oyunu Başlat'); play.onclick = () => createGame(q.id);
    const edit = el('button', 'secondary', 'Düzenle'); edit.onclick = () => fetchQuiz(q.id, openEditor);
    const dl = el('button', 'secondary', 'İndir'); dl.title = 'Quizi (görsel ve sesleriyle) JSON olarak indir'; dl.onclick = () => fetchQuiz(q.id, downloadQuiz);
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
  if (f.size > 60 * 1024 * 1024) return flash('Dosya çok büyük (en fazla ~60 MB).');
  let data;
  try { data = JSON.parse(await f.text()); } catch (err) { return flash('Geçersiz JSON dosyası.'); }
  const arr = (Array.isArray(data) ? data : [data]).filter(x => x && typeof x === 'object');
  if (!arr.length) return flash('Dosyada quiz bulunamadı.');
  let ok = 0, fail = '';
  for (const q of arr) {
    const qs = Array.isArray(q.questions) ? q.questions.map(x => (x && typeof x === 'object') ? { ...x } : x) : null;
    const srcs = qs ? qs.map(x => ({ imgNew: true, audNew: true, revNew: true })) : [];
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

// ---------- audio helpers ----------
const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
const AUDIO_TYPES = /^audio\/(mpeg|mp3|ogg|wav|x-wav|wave|mp4|x-m4a|aac|webm)$/;
const AUDIO_ACCEPT = 'audio/mpeg,audio/mp3,audio/ogg,audio/wav,audio/x-wav,audio/mp4,audio/x-m4a,audio/aac,audio/webm';
const fmtSize = (b) => b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
function dataUrlToBlobUrl(d) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(d);
  if (!m) return '';
  const bin = atob(m[2]); const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([u8], { type: m[1] }));
}
const dataUrlBytes = (d) => Math.floor((d.length - d.indexOf(',') - 1) * 3 / 4);
function revokeAudio(q) { if (q.audioUrl) { try { URL.revokeObjectURL(q.audioUrl); } catch (e) {} q.audioUrl = null; } }
function setupAudio(q) { // fill preview fields for a question that carries an audio data URL
  if (q.audio) { q.audioUrl = dataUrlToBlobUrl(q.audio); q.audioSize = dataUrlBytes(q.audio); if (!q.audioName) q.audioName = 'Kayıtlı ses'; }
}
const CHUNK = 400 * 1024;
async function uploadAudio(dataUrl) {
  const total = Math.ceil(dataUrl.length / CHUNK) || 1;
  const uploadId = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  let res;
  for (let i = 0; i < total; i++) {
    res = await new Promise(r => socket.emit('quiz:audioChunk', { uploadId, index: i, total, data: dataUrl.slice(i * CHUNK, (i + 1) * CHUNK) }, r));
    if (!res || !res.ok) return res || { ok: false, error: 'ses yüklenemedi.' };
  }
  return res;
}

// ---------- editor ----------
function blankQ() { return { type: 'choice', text: '', options: ['', '', '', ''], correct: 0, time: 20, points: 1000 }; }
const QTYPES = [['choice', 'Çoktan seçmeli'], ['estimate', 'Sayı tahmini'], ['text', 'Yazılı cevap']];
// same rules as the server: "8.849" (dot + exactly 3 digits = thousands), "8,5", "1.234,5"
function parseNumInput(v) {
  const t = String(v == null ? '' : v).trim().replace(/[\s']/g, '');
  if (!t || !/^-?[\d.,]+$/.test(t) || !/\d/.test(t)) return null;
  const neg = t[0] === '-', u = neg ? t.slice(1) : t;
  let n;
  if (u.includes(',')) {
    const p = u.split(',');
    if (p.length > 2 || (p[0].includes('.') && !/^\d{1,3}(\.\d{3})+$/.test(p[0])) || !/^\d*$/.test(p[1])) return null;
    n = Number(p[0].replace(/\./g, '') + '.' + (p[1] || '0'));
  } else if (u.includes('.')) {
    if (/^\d{1,3}(\.\d{3})+$/.test(u)) n = Number(u.replace(/\./g, ''));
    else if (/^\d*\.\d+$/.test(u)) n = Number((u[0] === '.' ? '0' : '') + u);
    else return null;
  } else n = Number(u);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}
function setTypeVis(box, type) {
  box.querySelector('.f-choice').classList.toggle('hidden', type !== 'choice');
  box.querySelector('.f-est').classList.toggle('hidden', type !== 'estimate');
  box.querySelector('.f-text').classList.toggle('hidden', type !== 'text');
}
function openEditor(q) {
  if (editing) editing.questions.forEach(revokeAudio);
  editing = q ? JSON.parse(JSON.stringify(q)) : { title: '', questions: [blankQ()] };
  editing.questions.forEach((x, i) => { if (!x.type) x.type = 'choice'; if (!Array.isArray(x.options)) x.options = []; if (typeof x.correct !== 'number') x.correct = 0; while (x.options.length < 4) x.options.push(''); if (x.image && q) x.orig = i; if (x.revealImage && q) x.revOrig = i; if (x.audio && q) { x.audOrig = i; setupAudio(x); } });
  $('qzTitle').value = editing.title;
  renderEditor();
  show('v-edit');
}
function syncEditor() {
  editing.title = $('qzTitle').value;
  document.querySelectorAll('.qedit').forEach((box, i) => {
    const q = editing.questions[i];
    q.text = box.querySelector('.qt').value;
    q.type = box.querySelector('.qtype').value;
    q.answer = box.querySelector('.eans').value;
    q.answerMax = box.querySelector('.emax').value;
    q.unit = box.querySelector('.eunit').value;
    q.accepted = box.querySelector('.acc').value.split('\n');
    q.time = parseInt(box.querySelector('.tm').value, 10) || 20;
    const pv = box.querySelector('.pt').value.trim();
    q.points = pv === '' ? 1000 : Math.max(0, Math.round(Number(pv)) || 0);
    q.section = box.querySelector('.sec').value;
    q.display = box.querySelector('.disp').value;
    q.hint = box.querySelector('.hnt').value;
    q.memorizeSeconds = Math.min(60, Math.max(0, parseInt(box.querySelector('.mem').value, 10) || 0));
    const pp = box.querySelector('.pop'); if (pp) q.playOnPlayers = pp.checked;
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
    const tr = el('div', 'row'); tr.style.marginTop = '8px';
    tr.appendChild(el('span', 'muted', 'Soru tipi:'));
    const qtype = el('select', 'qtype'); qtype.style.width = 'auto';
    QTYPES.forEach(([v, l]) => { const o = el('option', null, l); o.value = v; if ((q.type || 'choice') === v) o.selected = true; qtype.appendChild(o); });
    qtype.onchange = () => setTypeVis(box, qtype.value);
    tr.appendChild(qtype);
    box.appendChild(tr);
    const est = el('div', 'metagrid f-est');
    const mkE = (cls, label, ph, val, max, mode) => { const w = el('label', 'metaf'); w.appendChild(el('span', 'muted', label)); const inp = el('input', cls); inp.maxLength = max; inp.placeholder = ph; inp.value = val == null ? '' : val; if (mode) inp.setAttribute('inputmode', mode); w.appendChild(inp); est.appendChild(w); return inp; };
    mkE('eans', 'Cevap', '8849', q.answer, 20, 'decimal');
    mkE('emax', 'Üst sınır (opsiyonel)', 'Aralık için, örn. 15', q.answerMax, 20, 'decimal');
    mkE('eunit', 'Birim', 'm, L, dk, yıl', q.unit, 12);
    est.appendChild(el('div', 'muted', 'Üst sınır girilirse doğru cevap aralıktır (örn. 12–15). Ondalık için virgül kullan; nokta + 3 hane binlik ayıraçtır.'));
    box.appendChild(est);
    const txt = el('div', 'f-text'); txt.style.marginTop = '8px';
    txt.appendChild(el('span', 'muted', 'Kabul edilen cevaplar (her satıra bir tane, ilki ekranda gösterilir)'));
    const acc = document.createElement('textarea'); acc.className = 'acc'; acc.rows = 3; acc.value = (q.accepted || []).join('\n');
    txt.appendChild(acc);
    txt.appendChild(el('div', 'muted', 'Büyük/küçük harf, Türkçe karakter ve noktalama farkı yok sayılır; küçük yazım hataları kabul edilir.'));
    box.appendChild(txt);
    const meta = el('div', 'metagrid');
    const mk = (cls, label, ph, val, max) => { const w = el('label', 'metaf'); w.appendChild(el('span', 'muted', label)); const inp = el('input', cls); inp.maxLength = max; inp.placeholder = ph; inp.value = val || ''; w.appendChild(inp); meta.appendChild(w); return inp; };
    mk('sec', 'Bölüm', 'Boş bırakılırsa önceki bölüm sürer', q.section, 60);
    mk('disp', 'Ekranda büyük göster (emoji/metin)', '🦶🛏️📏', q.display, 60);
    mk('hnt', 'İpucu', 'İsteğe bağlı', q.hint, 200);
    const mem = mk('mem', 'Ezberleme süresi (sn, görselli soru)', '0', q.memorizeSeconds || 0, 2); mem.type = 'number'; mem.min = 0; mem.max = 60; mem.removeAttribute('maxlength');
    box.appendChild(meta);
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
    const rr = el('div', 'imgrow');
    const fr = document.createElement('input'); fr.type = 'file'; fr.accept = 'image/png,image/jpeg,image/webp,image/gif'; fr.className = 'hidden';
    const addR = el('button', 'secondary', q.revealImage ? 'Cevap görselini değiştir' : 'Cevap görseli ekle'); addR.type = 'button';
    addR.onclick = () => fr.click();
    rr.append(addR, fr);
    if (q.revealImage) {
      const th = el('img', 'thumb'); th.src = q.revealImage; th.alt = 'Cevap görseli önizleme';
      const rm = el('button', 'danger', 'Kaldır'); rm.type = 'button';
      rm.onclick = () => { syncEditor(); delete q.revealImage; delete q.revNew; delete q.revOrig; renderEditor(); };
      rr.append(th, rm);
    }
    fr.onchange = async () => {
      const f = fr.files[0]; if (!f) return;
      try { const d = await processImage(f); syncEditor(); q.revealImage = d; q.revNew = true; renderEditor(); flash(''); }
      catch (err) { flash('Soru ' + (i + 1) + ': ' + err.message); fr.value = ''; }
    };
    box.appendChild(rr);
    const ar = el('div', 'imgrow');
    const fa = document.createElement('input'); fa.type = 'file'; fa.accept = AUDIO_ACCEPT; fa.className = 'hidden';
    const addA = el('button', 'secondary', q.audio ? 'Sesi değiştir' : 'Ses ekle'); addA.type = 'button';
    addA.onclick = () => fa.click();
    ar.append(addA, fa);
    if (q.audio) {
      const au = document.createElement('audio'); au.controls = true; au.preload = 'metadata'; au.src = q.audioUrl || ''; au.style.maxWidth = '260px';
      const nm = el('span', 'muted', `${q.audioName || 'Ses'} (${fmtSize(q.audioSize || 0)})`);
      const rmA = el('button', 'danger', 'Kaldır'); rmA.type = 'button';
      rmA.onclick = () => { syncEditor(); revokeAudio(q); delete q.audio; delete q.audioNew; delete q.audOrig; delete q.playOnPlayers; renderEditor(); };
      ar.append(au, nm, rmA);
    }
    fa.onchange = async () => {
      const f = fa.files[0]; if (!f) return;
      if (!AUDIO_TYPES.test(f.type)) { flash(`Soru ${i + 1}: desteklenmeyen ses türü (MP3, OGG, WAV, M4A, AAC veya WEBM).`); fa.value = ''; return; }
      if (f.size > MAX_AUDIO_BYTES) { flash(`Soru ${i + 1}: ses dosyası çok büyük (en fazla 3 MB).`); fa.value = ''; return; }
      try { const d = await readAsDataURL(f); syncEditor(); revokeAudio(q); q.audio = d; q.audioNew = true; q.audioName = f.name; q.audioSize = f.size; q.audioUrl = URL.createObjectURL(f); renderEditor(); flash(''); }
      catch (err) { flash(`Soru ${i + 1}: ses dosyası okunamadı.`); fa.value = ''; }
    };
    box.appendChild(ar);
    if (q.audio) {
      const lab = el('label', 'muted'); lab.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:6px;cursor:pointer';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 'pop'; cb.checked = !!q.playOnPlayers; cb.style.width = 'auto';
      lab.append(cb, document.createTextNode('Oyuncuların telefonunda da çal'));
      box.appendChild(lab);
    }
    const fch = el('div', 'f-choice');
    box.appendChild(fch);
    q.options.forEach((o, j) => {
      const r = el('div', 'optrow');
      const radio = document.createElement('input'); radio.type = 'radio'; radio.name = 'c' + i; radio.value = j; radio.checked = q.correct === j; radio.title = 'Doğru cevap';
      const sh = el('span', 'shape opt' + j, SHAPES[j]);
      const inp = el('input', 'ot'); inp.maxLength = 100; inp.value = o; inp.placeholder = j < 2 ? `Seçenek ${j + 1} (zorunlu)` : `Seçenek ${j + 1} (isteğe bağlı)`;
      r.append(radio, sh, inp);
      fch.appendChild(r);
    });
    fch.appendChild(el('div', 'muted', 'Doğru cevabı soldaki daireyle işaretle. Boş seçenekler yok sayılır.'));
    setTypeVis(box, q.type || 'choice');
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
    const type = q.type || 'choice';
    if (!q.text.trim()) return flash(`Soru ${i + 1}: soru metni boş.`);
    if (type === 'choice') {
      if (opts.length < 2) return flash(`Soru ${i + 1}: en az 2 seçenek gerekli.`);
      if (!(q.correct in map)) return flash(`Soru ${i + 1}: doğru cevap boş bir seçenek.`);
    }
    const item = { text: q.text.trim(), options: opts, correct: map[q.correct], time: q.time, points: q.points === undefined ? 1000 : q.points };
    if (type !== 'choice') {
      item.type = type;
      // options are kept (unused) so the question can be switched back; dropped if they are not a valid set
      if (opts.length < 2 || !(q.correct in map)) { delete item.options; delete item.correct; }
      if (type === 'estimate') {
        const a = parseNumInput(q.answer);
        if (a === null) return flash(`Soru ${i + 1}: cevap geçerli bir sayı olmalı.`);
        item.answer = a;
        if (String(q.answerMax || '').trim()) {
          const b = parseNumInput(q.answerMax);
          if (b === null) return flash(`Soru ${i + 1}: üst sınır geçerli bir sayı olmalı.`);
          if (b !== a) { item.answer = Math.min(a, b); item.answerMax = Math.max(a, b); }
        }
        if (q.unit && q.unit.trim()) item.unit = q.unit.trim();
      } else {
        const acc = (q.accepted || []).map(s => s.trim()).filter(Boolean);
        if (!acc.length) return flash(`Soru ${i + 1}: en az bir kabul edilen cevap gerekli.`);
        item.accepted = acc;
      }
    }
    if (q.image) item.image = q.image;
    if (q.revealImage) item.revealImage = q.revealImage;
    if (q.section && q.section.trim()) item.section = q.section.trim();
    if (q.display && q.display.trim()) item.display = q.display.trim();
    if (q.hint && q.hint.trim()) item.hint = q.hint.trim();
    if (q.memorizeSeconds > 0) item.memorizeSeconds = q.memorizeSeconds;
    if (q.audio) { item.audio = q.audio; item.playOnPlayers = !!q.playOnPlayers; }
    clean.questions.push(item);
  }
  const flat = editing.questions.map(q => ({ revNew: q.revNew, revOrig: q.revOrig, image: q.image, imgNew: q.imgNew, orig: q.orig, audio: q.audio, audNew: q.audioNew, audOrig: q.audOrig }));
  saveWithImages(clean, flat).then((res) => {
    if (!res.ok) return flash(res.error);
    flash('');
    show('v-list'); loadList();
  });
};
// small packets only: upload each new image separately (quiz:image) and audio in chunks (quiz:audioChunk), then save with references
async function saveWithImages(clean, srcs) {
  for (let i = 0; i < clean.questions.length; i++) {
    const s = srcs[i], item = clean.questions[i];
    if (item.image) {
      if (!s.imgNew && s.orig !== undefined) item.image = 'keep:' + s.orig;
      else {
        const up = await new Promise(r => socket.emit('quiz:image', item.image, r));
        if (!up || !up.ok) return { ok: false, error: `Soru ${i + 1}: ` + ((up && up.error) || 'görsel yüklenemedi.') };
        item.image = 'ref:' + up.ref;
      }
    }
    if (item.revealImage) {
      if (!s.revNew && s.revOrig !== undefined) item.revealImage = 'keep:' + s.revOrig;
      else {
        const up = await new Promise(r => socket.emit('quiz:image', item.revealImage, r));
        if (!up || !up.ok) return { ok: false, error: `Soru ${i + 1}: ` + ((up && up.error) || 'cevap görseli yüklenemedi.') };
        item.revealImage = 'ref:' + up.ref;
      }
    }
    if (item.audio) {
      if (!s.audNew && s.audOrig !== undefined) item.audio = 'keep:' + s.audOrig;
      else {
        const up = await uploadAudio(item.audio);
        if (!up || !up.ok) return { ok: false, error: `Soru ${i + 1}: ` + ((up && up.error) || 'ses yüklenemedi.') };
        item.audio = 'ref:' + up.ref;
      }
    }
  }
  return new Promise(r => socket.emit('quiz:save', clean, r));
}

// ---------- game ----------
let hasHint = false, hs = { end: 0, left: 0, paused: false };
const STEPS = ['section', 'memorize', 'question', 'locked', 'results'];
function createGame(id) {
  socket.emit('game:create', id, (res) => {
    if (!res.ok) return flash(res.error);
    phase = 'lobby'; hostKey = res.hostKey || ''; gamePin = res.pin; gameSave();
    $('lobbyTitle').textContent = res.title;
    $('pin').textContent = res.pin;
    $('joinUrl').textContent = joinBase.replace(/^https?:\/\//, ''); renderQr(res.pin);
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
    const p = el('button', 'chip chip-player', n); p.type = 'button';
    if (phase === 'lobby') { p.title = 'Çıkarmak için tıkla'; p.onclick = () => socket.emit('player:kick', n); }
    box.appendChild(p);
  });
}
socket.on('lobby:update', (d) => {
  d.removed.forEach(n => lobbyNames.delete(n));
  d.added.forEach(n => lobbyNames.add(n));
  renderLobby(d.count);
});
$('startBtn').onclick = () => socket.emit('game:start');
$('cancelGame').onclick = () => { stopHostAudio(); socket.emit('game:end'); phase = 'idle'; gamePin = ''; gameSave(); show('v-list'); };
const nextStep = () => socket.emit('game:next', { from: phase }); // phase tells the server which screen we saw
$('nextBtn').onclick = () => { nextStep(); $('nextBtn').blur(); };
$('secStart').onclick = nextStep;
$('pauseBtn').onclick = () => { socket.emit('game:pause'); $('pauseBtn').blur(); };
$('plusBtn').onclick = () => { socket.emit('game:addTime'); $('plusBtn').blur(); };
$('hintBtn').onclick = () => { socket.emit('game:hint'); $('hintBtn').blur(); };
$('helpBtn').onclick = () => { const t = $('helpTip'); const open = t.classList.toggle('hidden') === false; $('helpBtn').setAttribute('aria-expanded', String(open)); $('helpBtn').blur(); };
$('again').onclick = () => { phase = 'idle'; gamePin = ''; gameSave(); show('v-list'); loadList(); };
socket.on('error:msg', flash);

// keyboard: Space / Right arrow = next step, P = pause, H = hint
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || !authed || !STEPS.includes(phase)) return;
  const t = e.target;
  if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
  const k = e.key;
  if (k === ' ' || k === 'ArrowRight') { e.preventDefault(); if (!e.repeat) nextStep(); }
  else if (k === 'p' || k === 'P') { if (phase === 'question' && !e.repeat) socket.emit('game:pause'); }
  else if (k === 'h' || k === 'H') { if (phase === 'question' && hasHint && !e.repeat) socket.emit('game:hint'); }
});
document.addEventListener('keyup', (e) => { if (e.key === ' ' && STEPS.includes(phase) && !(e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName))) e.preventDefault(); });

function updateNext(last) {
  const b = $('nextBtn');
  $('v-question').dataset.phase = phase;
  if (phase === 'memorize') b.textContent = 'Ezberi geç';
  else if (phase === 'question') b.textContent = 'Süreyi bitir';
  else if (phase === 'locked') b.textContent = 'Cevabı göster';
  else if (phase === 'results') b.textContent = last ? 'Podyumu göster' : 'Sonraki soru';
}
let lastQ = false;

// results screen: answer + leaderboard together (compact two-column layout)
function setResultsMode(on) {
  $('v-question').classList.toggle('res', on);
  document.body.classList.toggle('hres', on);
  $('resLb').classList.toggle('hidden', !on);
  if (!on) { $('lb').innerHTML = ''; }
}

// host clock: counts down the question time; frozen while paused
function renderPause() {
  $('pauseBtn').textContent = hs.paused ? 'Devam' : 'Durdur';
  $('cd').classList.toggle('paused', hs.paused);
}
function setTimerFill(frac, low) {
  const f = $('hTimerFill'); if (!f) return;
  f.style.transform = 'scaleX(' + Math.max(0, Math.min(1, frac)) + ')';
  f.classList.toggle('low', !!low);
}
function startTick() {
  clearInterval(cdTimer);
  const tick = () => {
    const ms = hs.paused ? hs.left : hs.end - Date.now();
    $('cd').textContent = Math.max(0, Math.ceil(ms / 1000));
    if (!hs.total || ms > hs.total) hs.total = Math.max(ms, 1);
    setTimerFill(ms / hs.total, ms <= 5000);
    if (!hs.paused && ms <= 0) clearInterval(cdTimer);
  };
  tick(); cdTimer = setInterval(tick, 200);
}
function setClock(ms, paused) { hs = { end: Date.now() + ms, left: ms, paused: !!paused, total: hs.total }; renderPause(); startTick(); }
function setStatus(txt) { const s = $('hqStatus'); s.textContent = txt || ''; s.classList.toggle('hidden', !txt); }

// fills in question text/options and starts the clock (question is now open for answers)
function applyOpen(q) {
  phase = 'question';
  $('hqText').textContent = q.text;
  $('hqText').classList.remove('hidden');
  const box = $('hqOpts'); box.innerHTML = '';
  box.classList.toggle('typed', q.type === 'estimate' || q.type === 'text');
  if (q.type === 'estimate') box.appendChild(el('div', 'tp-wait', 'Sayı tahmini: cevaplar telefonlardan geliyor' + (q.unit ? ' (' + q.unit + ')' : '') + '.'));
  else if (q.type === 'text') box.appendChild(el('div', 'tp-wait', 'Yazılı cevap: cevaplar telefonlardan geliyor.'));
  else (q.options || []).forEach((o, i) => {
    const d = el('div', 'hopt opt' + i);
    d.append(el('span', 'shape', SHAPES[i]), el('span', 'hlabel', o));
    box.appendChild(d);
  });
  box.classList.remove('hidden');
  setStatus('');
  $('qCtrl').classList.remove('hidden');
  setClock(q.remainingMs, q.paused);
  updateNext();
}

socket.on('question:start', (q) => {
  $('hqNum').textContent = `Soru ${q.index + 1} / ${q.total}`;
  $('hqSec').textContent = q.section || ''; $('hqSec').classList.toggle('hidden', !q.section);
  hs.total = 0; setTimerFill(1);
  const hd = $('hqDisplay');
  if (q.display) { hd.textContent = q.display; hd.classList.remove('hidden'); } else { hd.textContent = ''; hd.classList.add('hidden'); }
  hasHint = !!q.hasHint;
  $('hqHint').classList.add('hidden'); $('hqHint').textContent = '';
  $('hintBtn').classList.toggle('hidden', !hasHint);
  $('hintBtn').textContent = 'İpucu göster';
  const hi = $('hqImg');
  if (q.image && q.imageUrl) { hi.src = q.imageUrl; hi.classList.remove('hidden'); }
  else { hi.classList.add('hidden'); hi.removeAttribute('src'); }
  $('hqReveal').classList.add('hidden'); $('hqReveal').removeAttribute('src');
  startHostAudio(q);
  $('answered').textContent = '0';
  setResultsMode(false);
  lastQ = q.index === q.total - 1;
  if (q.memorize) {
    phase = 'memorize';
    $('hqText').textContent = 'Görseli aklında tut!';
    $('hqOpts').classList.add('hidden');
    $('qCtrl').classList.add('hidden');
    setStatus('Ezberleme süresi');
    hs = { end: Date.now() + q.memorize * 1000, left: q.memorize * 1000, paused: false, total: q.memorize * 1000 }; renderPause(); startTick();
    updateNext();
  } else applyOpen(q);
  show('v-question');
});
// memorize phase over: hide the image, show options, start the question clock
socket.on('question:open', (q) => {
  $('hqImg').classList.add('hidden'); $('hqImg').removeAttribute('src');
  applyOpen(q);
});
socket.on('timer:sync', (t) => { if (phase === 'question') setClock(t.remainingMs, t.paused); });
socket.on('question:hint', (h) => {
  $('hqHint').textContent = h.text; $('hqHint').classList.remove('hidden');
  $('hintBtn').textContent = 'İpucu gösterildi';
});
socket.on('question:locked', (d) => {
  phase = 'locked';
  clearInterval(cdTimer);
  $('cd').textContent = '0'; $('cd').classList.remove('paused'); setTimerFill(0);
  $('answered').textContent = `${d.answered} / ${d.total}`;
  $('qCtrl').classList.add('hidden');
  setStatus(`Süre doldu. ${d.answered} / ${d.total} kişi cevapladı`);
  updateNext();
});
// ---------- host question audio ----------
const hAudio = $('hqAudio');
let hAudioOn = false;
function syncAudioBtn() { $('aPlay').textContent = hAudio.paused ? '▶' : '⏸'; }
function stopHostAudio() {
  hAudioOn = false;
  try { hAudio.pause(); } catch (e) {}
  hAudio.removeAttribute('src'); try { hAudio.load(); } catch (e) {}
  $('audioBar').classList.add('hidden');
}
function startHostAudio(q) {
  stopHostAudio();
  if (!q.audio || !q.audioUrl) return;
  hAudioOn = true;
  hAudio.src = q.audioUrl;
  $('audioBar').classList.remove('hidden');
  $('aVol').value = hAudio.volume;
  syncAudioBtn();
  const p = hAudio.play();
  if (p && p.catch) p.catch(() => { syncAudioBtn(); });
}
hAudio.addEventListener('play', syncAudioBtn);
hAudio.addEventListener('pause', syncAudioBtn);
hAudio.addEventListener('ended', syncAudioBtn);
$('aPlay').onclick = () => { if (!hAudioOn) return; if (hAudio.paused) hAudio.play().catch(() => {}); else hAudio.pause(); };
$('aReplay').onclick = () => { if (!hAudioOn) return; hAudio.currentTime = 0; hAudio.play().catch(() => {}); };
$('aVol').oninput = () => { hAudio.volume = Number($('aVol').value); };

socket.on('question:progress', (p) => {
  $('answered').textContent = `${p.answered} / ${p.total}`;
  if (phase === 'locked') setStatus(`Süre doldu. ${p.answered} / ${p.total} kişi cevapladı`);
});

// estimate / text reveal: the correct answer, then the 5 closest guesses or the most common wrong answers (textContent only, never innerHTML)
function renderTypedResults(r) {
  const box = $('hqOpts'); box.innerHTML = ''; box.classList.add('typed');
  const ans = el('div', 'tp-ans');
  ans.append(el('div', 'tp-label', 'Doğru cevap'), el('div', 'tp-big', r.answerText || ''));
  box.appendChild(ans);
  const list = (head, rows) => {
    box.appendChild(el('div', 'tp-head', head));
    const ul = el('ul', 'tp-list');
    rows.forEach(x => { const li = el('li'); li.append(...x); ul.appendChild(li); });
    box.appendChild(ul);
  };
  if (r.type === 'estimate') {
    box.appendChild(el('div', 'tp-stat', r.answered + ' tahmin geldi'));
    if (r.closest && r.closest.length) list('En yakın tahminler', r.closest.map(c => [el('span', 'tn', c.name), el('span', 'tv', c.text), el('span', 'td', c.diff)]));
  } else {
    box.appendChild(el('div', 'tp-stat', '%' + r.pct + ' doğru (' + r.correctCount + ' / ' + r.answered + ')'));
    if (r.wrong && r.wrong.length) list('En çok yazılan yanlış cevaplar', r.wrong.map(w => [el('span', 'tn', w.text), el('span', 'td', w.count + ' kişi')]));
    else if (r.answered) box.appendChild(el('div', 'tp-head', 'Yanlış cevap yok.'));
  }
}

socket.on('question:results', (r) => {
  stopHostAudio();
  phase = 'results';
  clearInterval(cdTimer);
  $('cd').textContent = ''; $('cd').classList.remove('paused'); setTimerFill(0);
  setStatus('');
  setResultsMode(true);
  if (r.type === 'estimate' || r.type === 'text') renderTypedResults(r);
  else document.querySelectorAll('#hqOpts .hopt').forEach((d, i) => {
    d.classList.toggle('dim', i !== r.correct);
    d.classList.toggle('right', i === r.correct);
    d.querySelectorAll('.cnt').forEach(x => x.remove());
    d.appendChild(el('span', 'cnt', String(r.distribution[i])));
  });
  const rv = $('hqReveal');
  if (r.revealImage) { rv.src = r.revealImage; rv.classList.remove('hidden'); } else { rv.classList.add('hidden'); rv.removeAttribute('src'); }
  const ol = $('lb'); ol.innerHTML = '';
  r.top.forEach(p => {
    const li = el('li', p.rank <= 3 ? 'top top' + p.rank : '');
    const mv = p.delta > 0 ? '▲' + p.delta : p.delta < 0 ? '▼' + (-p.delta) : '–';
    li.append(el('span', 'rk', String(p.rank)), el('span', 'nm', p.name), el('span', 'gain', p.gain ? '+' + p.gain : ''),
      el('span', 'mv ' + (p.delta > 0 ? 'up' : p.delta < 0 ? 'down' : 'same'), mv), el('span', 'sc', String(p.score)));
    ol.appendChild(li);
  });
  lastQ = !!r.last;
  updateNext(lastQ);
});

socket.on('section:card', (c) => {
  stopHostAudio();
  phase = 'section';
  clearInterval(cdTimer);
  $('secTitle').textContent = c.title;
  $('secInfo').textContent = `Soru ${c.index + 1} / ${c.total}`;
  show('v-section');
});

socket.on('game:final', (d) => {
  stopHostAudio();
  phase = 'final';
  const pod = $('podium'); pod.innerHTML = '';
  [[1, 'p2'], [0, 'p1'], [2, 'p3']].forEach(([idx, cls]) => {
    const p = d.ranking[idx]; if (!p) return;
    const w = el('div', 'pod ' + cls);
    const blk = el('div', 'block');
    blk.append(el('div', 'pnum', String(idx + 1)), el('div', 'nm', p.name), el('div', 'psc', p.score + ' puan'));
    w.append(blk);
    pod.appendChild(w);
  });
  const rest = $('rest'); rest.innerHTML = '';
  d.ranking.slice(3).forEach(p => { const li = el('li'); li.append(el('span', null, `${p.rank}. ${p.name}`), el('span', null, p.score)); rest.appendChild(li); });
  show('v-final');
});

socket.on('game:ended', () => { stopHostAudio(); phase = 'idle'; gamePin = ''; gameSave(); clearInterval(cdTimer); flash('Oyun sona erdi.'); show('v-list'); });
socket.on('disconnect', () => flash('Sunucu bağlantısı koptu, yeniden bağlanılıyor… (oyun 60 sn korunur)'));
socket.on('connect_error', (e) => flash('Sunucuya bağlanılamadı' + (e && e.message === 'too many connections' ? ': çok fazla bağlantı.' : '.')));
// the password is never stored: after login the server hands out a random session token
function tokGet() { try { return sessionStorage.getItem('qn-host-tok') || ''; } catch (e) { return ''; } }
function tokSet(v) { try { if (v) sessionStorage.setItem('qn-host-tok', v); else sessionStorage.removeItem('qn-host-tok'); sessionStorage.removeItem('qn-host-pw'); } catch (e) {} }
function authenticate(pw, manual) {
  const cred = pw || (tokGet() ? { token: tokGet() } : '');
  socket.emit('host:auth', cred, (res) => {
    if (res && res.ok) {
      authed = true; if (res.token) tokSet(res.token); flash('');
      const g = gamePin ? { pin: gamePin, hostKey } : gameLoad();
      if (g && g.pin) resumeGame(g);
      else if (phase === 'idle') { show('v-list'); loadList(); }
    } else {
      authed = false; tokSet('');
      if (phase === 'idle') show('v-auth');
      if (manual || (res && res.error && pw)) flash(res && res.error || 'Giriş başarısız.');
      else if (res && res.error && !pw && !/Parola yanlış/.test(res.error)) flash(res.error);
    }
  });
}
// rejoin a running game after a short disconnect or page reload
function resumeGame(g) {
  socket.emit('host:resume', g, (res) => {
    if (!res || !res.ok) { gamePin = ''; gameSave(); if (phase === 'idle' || phase === 'lobby') { phase = 'idle'; show('v-list'); loadList(); } return; }
    gamePin = res.pin; hostKey = g.hostKey; gameSave(); flash('');
    if (res.state === 'lobby') {
      phase = 'lobby';
      $('lobbyTitle').textContent = res.title; $('pin').textContent = res.pin;
      $('joinUrl').textContent = joinBase.replace(/^https?:\/\//, ''); renderQr(res.pin);
      lobbyNames.clear(); res.players.forEach(n => lobbyNames.add(n)); renderLobby(res.players.length);
      show('v-lobby');
    }
  });
}
$('authBtn').onclick = () => authenticate($('hostPw').value, true);
$('hostPw').addEventListener('keydown', e => { if (e.key === 'Enter') authenticate($('hostPw').value, true); });
socket.on('connect', () => { flash(''); authenticate('', false); });
