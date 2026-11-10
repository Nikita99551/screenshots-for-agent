// Окно захвата (создаётся один раз и переиспользуется):
// выделение области на замороженном экране → редактор разметки с комментарием, заметками к меткам и голосом.
const $ = (s) => document.querySelector(s);

const COLORS = ['#FF3B30', '#FF9500', '#FFD60A', '#34C759', '#0A84FF', '#BF5AF2', '#FFFFFF', '#111111'];
const TOOL_KEYS = { a: 'arrow', ф: 'arrow', r: 'rect', к: 'rect', m: 'num', ь: 'num', n: 'num', т: 'num', p: 'pen', з: 'pen', b: 'blur', и: 'blur' };

const state = {
  mode: 'idle',
  screen: null,        // canvas со всем экраном (физические пиксели)
  scaleFactor: 1,
  editId: null,        // id существующего снимка при редактировании
  index: null,         // номер снимка в серии (для подписей меток «N.k»)
  img: null,           // canvas или Image вырезанной области
  annotations: [],
  tool: 'arrow',
  color: COLORS[0],
  drawing: null,       // текущая фигура в процессе рисования
  hits: [],            // прямоугольники плашек меток (для клика)
  noteFor: null,       // аннотация, заметка которой сейчас редактируется
  saving: false,
  voiceKey: 'Control+Space',
};

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

// ---------------- выделение ----------------
const bg = $('#bgCanvas');
// rect — текущая рамка (CSS-пиксели окна); drag — что тянем: 'new' (новая рамка), 'move', край или угол ('n', 'se'…)
const sel = { canvas: $('#selCanvas'), ctx: null, rect: null, drag: null, k: 1 };
sel.ctx = sel.canvas.getContext('2d');

// «Подгонка рамки»: после выделения рамка остаётся, её можно тянуть за края, Enter — в редактор.
// Выключено — как раньше: отпустил мышь и сразу редактор. Выбор запоминается.
let adjustOn = localStorage.getItem('adjustSel') !== '0';
function renderAdjToggle() {
  const b = $('#adjToggle');
  b.classList.toggle('on', adjustOn);
  b.title = adjustOn
    ? 'Подгонка рамки включена: после выделения можно потянуть за края, Enter — готово. Нажми, чтобы выключить'
    : 'Подгонка рамки выключена: отпустил мышь — сразу редактор. Нажми, чтобы включить';
}
$('#adjToggle').addEventListener('click', () => {
  adjustOn = !adjustOn;
  localStorage.setItem('adjustSel', adjustOn ? '1' : '0');
  renderAdjToggle();
});
renderAdjToggle();

// Сырые пиксели → canvas. От помощника приходят готовые RGBA, от запасного пути Electron — BGRA.
function rawToCanvas(raw, w, h, rgba) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  let img;
  if (rgba) {
    img = new ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, w * h * 4), w, h);
  } else {
    const src = new Uint32Array(bytes.buffer, bytes.byteOffset, w * h);
    img = new ImageData(w, h);
    const dst = new Uint32Array(img.data.buffer);
    for (let i = 0; i < src.length; i++) {
      const v = src[i];
      dst[i] = 0xff000000 | ((v & 0xff) << 16) | (v & 0xff00) | ((v >>> 16) & 0xff);
    }
  }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d', { willReadFrequently: true }).putImageData(img, 0, 0);
  return c;
}

// Снимок от помощника окно читает из файла само: так быстрее, чем пересылать 15 МБ из main.
async function loadRaw(url) {
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}

function setupSelect() {
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(window.innerWidth * dpr); const H = Math.round(window.innerHeight * dpr);
  bg.width = W; bg.height = H;
  sel.canvas.width = W; sel.canvas.height = H;
  sel.k = W / window.innerWidth;
  bg.getContext('2d').drawImage(state.screen, 0, 0, W, H); // один раз: дальше рисуется только затемнение
  drawSelect();
}

function drawSelect() {
  const { ctx, canvas } = sel;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const r = sel.rect;
  if (r) {
    const k = sel.k;
    const sx = r.x * k; const sy = r.y * k; const sw = r.w * k; const sh = r.h * k;
    ctx.clearRect(sx, sy, sw, sh);
    ctx.strokeStyle = '#ff5a28';
    ctx.lineWidth = 2 * k;
    ctx.strokeRect(sx + 1, sy + 1, sw - 2, sh - 2);
    // ручки на углах и серединах сторон — когда рамку можно подогнать
    if (adjustOn && (!sel.drag || sel.drag.kind !== 'new')) {
      const s = 8 * k;
      ctx.fillStyle = '#fff';
      ctx.lineWidth = 1.5 * k;
      for (const [hx, hy] of [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]]) {
        const cx = sx + sw * hx; const cy = sy + sh * hy;
        ctx.fillRect(cx - s / 2, cy - s / 2, s, s);
        ctx.strokeRect(cx - s / 2, cy - s / 2, s, s);
      }
    }
  }
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function normRect(x1, y1, x2, y2) {
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

// Что под курсором у готовой рамки: угол, край, середина (двигать) или ничего.
const HANDLE_CURSORS = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', move: 'move' };
function hitHandle(x, y) {
  const r = sel.rect;
  if (!r) return null;
  const t = 8;
  const L = Math.abs(x - r.x) <= t; const R = Math.abs(x - (r.x + r.w)) <= t;
  const T = Math.abs(y - r.y) <= t; const B = Math.abs(y - (r.y + r.h)) <= t;
  const inX = x >= r.x - t && x <= r.x + r.w + t; const inY = y >= r.y - t && y <= r.y + r.h + t;
  if (T && L) return 'nw'; if (T && R) return 'ne'; if (B && L) return 'sw'; if (B && R) return 'se';
  if (T && inX) return 'n'; if (B && inX) return 's'; if (L && inY) return 'w'; if (R && inY) return 'e';
  if (x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h) return 'move';
  return null;
}

function dragRect(d, p) {
  const W = window.innerWidth; const H = window.innerHeight;
  if (d.kind === 'new') return normRect(d.from.x, d.from.y, clamp(p.x, 0, W), clamp(p.y, 0, H));
  const o = d.orig; const dx = p.x - d.from.x; const dy = p.y - d.from.y;
  if (d.kind === 'move') return { x: clamp(o.x + dx, 0, W - o.w), y: clamp(o.y + dy, 0, H - o.h), w: o.w, h: o.h };
  let x1 = o.x; let y1 = o.y; let x2 = o.x + o.w; let y2 = o.y + o.h;
  if (d.kind.includes('w')) x1 = clamp(x1 + dx, 0, W);
  if (d.kind.includes('e')) x2 = clamp(x2 + dx, 0, W);
  if (d.kind.includes('n')) y1 = clamp(y1 + dy, 0, H);
  if (d.kind.includes('s')) y2 = clamp(y2 + dy, 0, H);
  return normRect(x1, y1, x2, y2);
}

const sizeText = (r) => `${Math.round(r.w * state.scaleFactor)} × ${Math.round(r.h * state.scaleFactor)}`;

function showSize(r) {
  const size = $('#selSize');
  size.style.display = 'block';
  size.textContent = sizeText(r);
  size.style.left = `${Math.min(r.x + r.w + 8, window.innerWidth - 90)}px`;
  size.style.top = `${Math.min(r.y + r.h + 8, window.innerHeight - 28)}px`;
}

// Панель «Готово» под рамкой справа (или над ней, если снизу нет места).
function showSelBar() {
  const r = sel.rect; const bar = $('#selBar');
  $('#selBarSize').textContent = sizeText(r);
  bar.hidden = false;
  const bw = bar.offsetWidth; const bh = bar.offsetHeight;
  let top = r.y + r.h + 10;
  if (top + bh > window.innerHeight - 8) top = r.y - bh - 10;
  if (top < 8) top = r.y + r.h - bh - 10; // рамка во весь экран — панель внутри неё
  bar.style.left = `${clamp(r.x + r.w - bw, 8, window.innerWidth - bw - 8)}px`;
  bar.style.top = `${top}px`;
}

function confirmSel() {
  const r = sel.rect;
  if (!r || r.w < 5 || r.h < 5) return;
  sel.rect = null; sel.drag = null;
  $('#selBar').hidden = true;
  sel.canvas.style.cursor = '';
  cropAndEdit(r);
}
$('#selOk').addEventListener('click', confirmSel);

sel.canvas.addEventListener('mousedown', (e) => {
  if (e.button === 2) { cancel(); return; }
  if (e.button !== 0) return;
  const p = { x: e.clientX, y: e.clientY };
  const h = adjustOn && sel.rect ? hitHandle(p.x, p.y) : null;
  if (h) sel.drag = { kind: h, from: p, orig: { ...sel.rect } };
  else { sel.drag = { kind: 'new', from: p }; sel.rect = { x: p.x, y: p.y, w: 0, h: 0 }; }
  $('#selHint').style.display = 'none';
  $('#selBar').hidden = true;
  drawSelect();
});
sel.canvas.addEventListener('dblclick', (e) => {
  if (adjustOn && hitHandle(e.clientX, e.clientY) === 'move') confirmSel();
});
sel.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('mousemove', (e) => {
  if (state.mode !== 'select') return;
  const p = { x: e.clientX, y: e.clientY };
  if (!sel.drag) {
    sel.canvas.style.cursor = adjustOn && sel.rect ? (HANDLE_CURSORS[hitHandle(p.x, p.y)] || '') : '';
    return;
  }
  sel.rect = dragRect(sel.drag, p);
  drawSelect();
  showSize(sel.rect);
});

window.addEventListener('mouseup', (e) => {
  if (state.mode !== 'select' || !sel.drag) return;
  const d = sel.drag;
  sel.rect = dragRect(d, { x: e.clientX, y: e.clientY });
  sel.drag = null;
  $('#selSize').style.display = 'none';
  const r = sel.rect;
  if (r.w < 5 || r.h < 5) {
    // случайный клик — начать заново; слишком сжатая рамка — вернуть как было
    if (d.kind === 'new') { sel.rect = null; $('#selHint').style.display = ''; } else sel.rect = d.orig;
    drawSelect();
    if (sel.rect) showSelBar();
    return;
  }
  if (!adjustOn) { sel.rect = null; cropAndEdit(r); return; }
  drawSelect();
  showSelBar();
});

function cropAndEdit(r) {
  // r в CSS-пикселях окна; изображение экрана — в физических.
  const k = (state.screen.naturalWidth || state.screen.width) / window.innerWidth;
  const sx = Math.round(r.x * k); const sy = Math.round(r.y * k);
  const sw = Math.max(1, Math.round(r.w * k)); const sh = Math.max(1, Math.round(r.h * k));
  const c = ShotDraw.makeCanvas(sw, sh);
  c.getContext('2d', { willReadFrequently: true }).drawImage(state.screen, sx, sy, sw, sh, 0, 0, sw, sh);
  state.img = c; // PNG кодируется только при сохранении, в фоновом потоке
  enterEdit();
}

// ---------------- редактор ----------------
const ed = { canvas: $('#editCanvas'), ctx: null, scale: 1 };
ed.ctx = ed.canvas.getContext('2d');
const comment = $('#comment');
const mic = $('#mic');
const noteBox = $('#noteBox');
const noteInput = $('#noteInput');
const noteMic = $('#noteMic');
Voice.decorate(mic);
Voice.decorate(noteMic);

function imgSize(im) { return [im.naturalWidth || im.width, im.naturalHeight || im.height]; }

function enterEdit() {
  state.mode = 'edit';
  $('#select').classList.remove('active');
  $('#edit').classList.add('active');
  const [w, h] = imgSize(state.img);
  ed.canvas.width = w;
  ed.canvas.height = h;
  fitCanvas();
  render();
  comment.focus();
}

function fitCanvas() {
  const stage = document.querySelector('.stage');
  const maxW = stage.clientWidth - 64; const maxH = stage.clientHeight - 32;
  const w = ed.canvas.width; const h = ed.canvas.height;
  ed.scale = Math.min(1, maxW / w, maxH / h);
  // маленькие снимки увеличиваем, чтобы было удобно рисовать
  if (w * ed.scale < 320 && h * ed.scale < 240) ed.scale = Math.min(maxW / w, maxH / h, 3);
  ed.canvas.style.width = `${Math.round(w * ed.scale)}px`;
  ed.canvas.style.height = `${Math.round(h * ed.scale)}px`;
}
window.addEventListener('resize', () => { if (state.mode === 'edit') { fitCanvas(); placeNoteBox(); } });

function render() {
  const { ctx, canvas } = ed;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(state.img, 0, 0);
  state.hits = [];
  const list = state.drawing ? [...state.annotations, state.drawing] : state.annotations;
  ShotDraw.drawAnnotations(ctx, list, { source: state.img, prefix: state.index, hits: state.hits, focus: state.noteFor });
}

function toImg(e) {
  const r = ed.canvas.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * ed.canvas.width;
  const y = (e.clientY - r.top) / r.height * ed.canvas.height;
  return [Math.max(0, Math.min(ed.canvas.width, x)), Math.max(0, Math.min(ed.canvas.height, y))];
}

function toClient(x, y) {
  const r = ed.canvas.getBoundingClientRect();
  return [r.left + x / ed.canvas.width * r.width, r.top + y / ed.canvas.height * r.height];
}

function strokeWidth() { return ShotDraw.baseWidth(ed.canvas.width, ed.canvas.height); }

// ---------------- заметки к меткам ----------------
// Номер, который получит метка: свой, если уже есть, иначе следующий по порядку рисования.
function labelOf(a) {
  const map = ShotDraw.labelMap(state.annotations);
  let k = map.get(a);
  if (!k) {
    k = 1;
    for (const b of state.annotations) { if (b === a) break; if (map.has(b)) k++; }
  }
  return state.index != null ? `${state.index}.${k}` : String(k);
}

function anchorOf(a) {
  if (a.type === 'num') return [a.x, a.y];
  if (a.type === 'arrow') return [a.x1, a.y1];
  return [Math.min(a.x1, a.x2), Math.max(a.y1, a.y2)];
}

function placeNoteBox() {
  if (!state.noteFor) return;
  const [ax, ay] = anchorOf(state.noteFor);
  let [cx, cy] = toClient(ax, ay);
  const bw = noteBox.offsetWidth || 380; const bh = noteBox.offsetHeight || 46;
  cx = Math.max(12, Math.min(window.innerWidth - bw - 12, cx - 20));
  cy += 22;
  if (cy + bh > window.innerHeight - 140) cy = Math.max(12, cy - bh - 60);
  noteBox.style.left = `${cx}px`;
  noteBox.style.top = `${cy}px`;
}

function openNote(a) {
  state.noteFor = a;
  $('#noteLabel').textContent = labelOf(a);
  noteInput.value = a.note || '';
  noteBox.hidden = false;
  placeNoteBox();
  render();
  noteInput.focus();
  noteInput.select();
}

function closeNote(focusComment = true) {
  if (!state.noteFor) return;
  if (Voice.isActive()) Voice.stop();
  const a = state.noteFor;
  a.note = noteInput.value.trim();
  if (!a.note) delete a.note;
  state.noteFor = null;
  noteBox.hidden = true;
  render();
  if (focusComment) comment.focus();
}

noteInput.addEventListener('input', () => {
  if (!state.noteFor) return;
  state.noteFor.note = noteInput.value;
  $('#noteLabel').textContent = labelOf(state.noteFor);
  render();
});
$('#noteDel').addEventListener('click', () => {
  const a = state.noteFor;
  if (!a) return;
  state.annotations = state.annotations.filter((b) => b !== a);
  state.noteFor = null;
  noteBox.hidden = true;
  render();
  comment.focus();
});
noteMic.addEventListener('click', () => Voice.toggle(noteInput, noteMic));

// ---------------- рисование ----------------
ed.canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  if (state.noteFor) closeNote(false);
  const [x, y] = toImg(e);
  const hit = state.hits.find((h) => x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h);
  if (hit) { openNote(hit.a); return; } // клик по номеру метки — редактировать её заметку
  const width = strokeWidth();
  const color = state.color;
  if (state.tool === 'num') {
    const pin = { type: 'num', x, y, color, width };
    state.annotations.push(pin);
    openNote(pin);
    return;
  }
  if (state.tool === 'pen') state.drawing = { type: 'pen', points: [[x, y]], color, width };
  else state.drawing = { type: state.tool, x1: x, y1: y, x2: x, y2: y, color, width };
  render();
});

window.addEventListener('mousemove', (e) => {
  if (state.mode !== 'edit' || !state.drawing) return;
  const [x, y] = toImg(e);
  if (state.drawing.type === 'pen') {
    const pts = state.drawing.points; const last = pts[pts.length - 1];
    if (Math.hypot(x - last[0], y - last[1]) > 1.5) pts.push([x, y]);
  } else { state.drawing.x2 = x; state.drawing.y2 = y; }
  render();
});

window.addEventListener('mouseup', (e) => {
  if (state.mode !== 'edit' || !state.drawing) return;
  const d = state.drawing; state.drawing = null;
  const tooSmall = d.type === 'pen' ? d.points.length < 2 : Math.hypot(d.x2 - d.x1, d.y2 - d.y1) < 4;
  if (tooSmall) {
    // просто клик: если попали по рамке или стрелке — открыть её заметку
    const [x, y] = toImg(e);
    const shape = ShotDraw.hitShape(state.annotations, x, y, Math.max(6, 10 / ed.scale));
    render();
    if (shape) openNote(shape);
    return;
  }
  state.annotations.push(d);
  render();
  if (d.type === 'rect' || d.type === 'arrow') openNote(d); // как в Snapik: нарисовал — сразу пишешь заметку
});

function setTool(t) {
  state.tool = t;
  document.querySelectorAll('#tools .tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
}
document.querySelectorAll('#tools .tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));

function setColor(c) {
  state.color = c;
  document.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s.dataset.color === c));
}
const colorsBox = $('#colors');
for (const c of COLORS) {
  const s = document.createElement('div');
  s.className = 'swatch'; s.dataset.color = c; s.style.background = c; s.title = c;
  s.addEventListener('click', () => setColor(c));
  colorsBox.appendChild(s);
}
setColor(COLORS[0]);

function undo() {
  const a = state.annotations.pop();
  if (a && a === state.noteFor) { state.noteFor = null; noteBox.hidden = true; }
  render();
}
$('#undo').addEventListener('click', undo);

// ---------------- голос ----------------
let msgTimer;
Voice.onMessage((code) => {
  $('#msg').textContent = Voice.messageText(code);
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => { $('#msg').textContent = ''; }, 6000);
});
mic.addEventListener('click', () => Voice.toggle(comment, mic));

let voiceKeyDownAt = 0;
let voiceStartedByKey = false;
function onVoiceKeyDown(e) {
  if (e.repeat) return;
  voiceKeyDownAt = performance.now();
  if (Voice.isActive()) { voiceStartedByKey = false; Voice.stop(); return; }
  voiceStartedByKey = true;
  // голос пишется туда, где стоит курсор: в заметку метки или в общий комментарий
  if (document.activeElement === noteInput && state.noteFor) Voice.start(noteInput, noteMic);
  else Voice.start(comment, mic);
}
// Удержание клавиши голоса дольше 0,4 с = «рация»: отпустил — запись закончилась.
window.addEventListener('keyup', (e) => {
  if (!voiceStartedByKey || e.code !== Keys.parse(state.voiceKey).code) return;
  voiceStartedByKey = false;
  if (Voice.isActive() && performance.now() - voiceKeyDownAt > 400) Voice.stop();
}, true);

// ---------------- сохранение / отмена ----------------
function cancel() {
  if (Voice.isActive()) Voice.cancel();
  api.send('capture:cancel');
}
$('#cancel').addEventListener('click', cancel);

async function done() {
  if (state.saving) return;
  state.saving = true;
  $('#done').disabled = true;
  if (Voice.isActive()) await Voice.stop(); // дождаться распознанного текста
  if (state.noteFor) closeNote(false);
  const t0 = performance.now();
  const payload = {
    id: state.editId,
    width: ed.canvas.width,
    height: ed.canvas.height,
    annotations: state.annotations,
    comment: comment.value.trim(),
  };
  const crop = state.editId ? null : state.img;
  // Окно прячем сразу; PNG кодируется в фоновом потоке, сохранение идёт в фоне.
  api.send('capture:hide');
  if (crop) payload.png = await ShotDraw.encodePng(crop);
  const tEnc = performance.now() - t0;
  await api.invoke('capture:save', payload);
  api.send('app:log', `save ${payload.width}x${payload.height} encode=${Math.round(tEnc)}ms total=${Math.round(performance.now() - t0)}ms`);
}
$('#done').addEventListener('click', done);

function handleKey(e) {
  if (state.mode === 'idle') return;
  if (Keys.matches(e, state.voiceKey)) { e.preventDefault(); if (state.mode === 'edit') onVoiceKeyDown(e); return; }
  const inNote = e.target === noteInput;
  if (e.key === 'Escape') {
    e.preventDefault();
    if (Voice.isActive()) { Voice.cancel(); return; } // Esc во время записи — только отменить запись
    if (inNote || state.noteFor) { closeNote(); return; }
    cancel();
    return;
  }
  if (state.mode === 'select') {
    if (e.key === 'Enter' && sel.rect && !sel.drag) { e.preventDefault(); confirmSel(); }
    return;
  }
  if (state.mode !== 'edit') return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); done(); return; } // Ctrl+Enter — сохранить откуда угодно
  if (inNote) {
    if (e.key === 'Enter') { e.preventDefault(); closeNote(); }
    return; // остальное — обычный ввод заметки
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); done(); return; }
  if (e.target === comment) return; // остальные клавиши — обычный ввод текста
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tool = TOOL_KEYS[e.key.toLowerCase()];
  if (tool) { setTool(tool); e.preventDefault(); }
  const digit = parseInt(e.key, 10);
  if (digit >= 1 && digit <= COLORS.length) setColor(COLORS[digit - 1]);
}
window.addEventListener('keydown', handleKey, true);

// клик по фону редактора (не по холсту) → фокус на комментарий
$('.stage').addEventListener('mousedown', (e) => { if (e.target === e.currentTarget) { closeNote(); comment.focus(); } });

// ---------------- жизненный цикл окна ----------------
function reset() {
  if (Voice.isActive()) Voice.cancel();
  state.mode = 'idle';
  state.screen = null; state.img = null; state.editId = null; state.index = null;
  state.annotations = []; state.drawing = null; state.saving = false; state.hits = []; state.noteFor = null;
  sel.rect = null; sel.drag = null;
  $('#selBar').hidden = true;
  sel.canvas.style.cursor = '';
  comment.value = '';
  noteInput.value = '';
  noteBox.hidden = true;
  $('#msg').textContent = '';
  $('#done').disabled = false;
  $('#selHint').style.display = '';
  $('#selSize').style.display = 'none';
  $('#select').classList.remove('active');
  $('#edit').classList.remove('active');
  bg.width = bg.height = 1; sel.canvas.width = sel.canvas.height = 1;
  ed.canvas.width = ed.canvas.height = 1;
}

api.on('capture:reset', reset);

api.on('capture:init', async (payload) => {
  const t0 = performance.now(); const tIpc = payload.sentAt ? Date.now() - payload.sentAt : -1;
  reset();
  state.index = payload.index ?? null;
  if (payload.voiceKey) state.voiceKey = payload.voiceKey;
  $('#voiceKeyHint').textContent = Keys.label(state.voiceKey);
  if (payload.mode === 'edit') {
    state.editId = payload.item.id;
    state.annotations = (payload.item.annotations || []).map((a) => ({ ...a }));
    state.img = await ShotDraw.loadImage(payload.image);
    comment.value = payload.item.comment || '';
    enterEdit();
  } else {
    state.scaleFactor = payload.scaleFactor || 1;
    const raw = payload.rawUrl ? await loadRaw(payload.rawUrl) : payload.raw;
    var tRead = performance.now() - t0;
    state.screen = rawToCanvas(raw, payload.width, payload.height, Boolean(payload.rawUrl));
    var tConv = performance.now() - t0;
    state.mode = 'select';
    $('#select').classList.add('active');
    setupSelect();
  }
  const tSetup = performance.now() - t0;
  await nextFrame();
  api.send('capture:ready');
  api.send('app:log', `init ipc=${tIpc}ms read=${Math.round(tRead || 0)}ms conv=${Math.round(tConv || 0)}ms setup=${Math.round(tSetup)}ms frame=${Math.round(performance.now() - t0 - tSetup)}ms`);
  window.focus();
  if (state.mode === 'edit') comment.focus();
});
