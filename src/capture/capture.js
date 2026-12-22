// Окно захвата (создаётся один раз и переиспользуется):
// выделение области на замороженном экране → редактор разметки с комментарием, заметками к меткам и голосом.
const $ = (s) => document.querySelector(s);

const COLORS = ['#FF3B30', '#FF9500', '#FFD60A', '#34C759', '#0A84FF', '#BF5AF2', '#FFFFFF', '#111111'];
const TOOL_KEYS = { a: 'arrow', ф: 'arrow', r: 'rect', к: 'rect', m: 'num', ь: 'num', n: 'num', т: 'num', p: 'pen', з: 'pen', b: 'blur', и: 'blur', h: 'marker', р: 'marker', l: 'ruler', д: 'ruler', i: 'pick', ш: 'pick' };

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
  selected: null,      // выделенная фигура: её можно двигать и растягивать за ручки
  markerColor: '#FFD60A', // у маркера свой цвет (по умолчанию жёлтый), у остальных инструментов — общий
  lastRegion: null,    // прошлая область на этом экране (Пробел — снять её же)
  ocrBusy: false,
  prevTool: 'arrow',   // инструмент до пипетки: после взятия цвета возвращаемся к нему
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

function cropAndEdit(r, auto = false) {
  // r в CSS-пикселях окна; изображение экрана — в физических.
  const k = (state.screen.naturalWidth || state.screen.width) / window.innerWidth;
  const sx = Math.round(r.x * k); const sy = Math.round(r.y * k);
  const sw = Math.max(1, Math.round(r.w * k)); const sh = Math.max(1, Math.round(r.h * k));
  const c = ShotDraw.makeCanvas(sw, sh);
  c.getContext('2d', { willReadFrequently: true }).drawImage(state.screen, sx, sy, sw, sh, 0, 0, sw, sh);
  state.img = c; // PNG кодируется только при сохранении, в фоновом потоке
  if (!auto) api.send('capture:region', { x: r.x, y: r.y, w: r.w, h: r.h, vw: window.innerWidth, vh: window.innerHeight });
  enterEdit();
}

// Прошлая область в координатах текущего окна (если масштаб экрана с тех пор поменялся — пересчитать).
function fitRegion(r) {
  if (!r || !r.vw || !r.vh) return null;
  const kx = window.innerWidth / r.vw; const ky = window.innerHeight / r.vh;
  const out = { x: r.x * kx, y: r.y * ky, w: r.w * kx, h: r.h * ky };
  return out.w >= 5 && out.h >= 5 ? out : null;
}

// Пробел на экране выделения: взять прошлую область (с подгонкой — рамкой, которую можно поправить).
function useLastRegion() {
  if (!state.lastRegion) return;
  $('#selHint').style.display = 'none';
  if (!adjustOn) { cropAndEdit(state.lastRegion); return; }
  sel.rect = { ...state.lastRegion };
  drawSelect();
  showSelBar();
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
  if (state.selected && !state.drawing && state.annotations.includes(state.selected)) drawSelection(ctx, state.selected);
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

let noteUndo = null; // список фигур до правки заметки (для Ctrl+Z); у только что нарисованной фигуры не нужен
function openNote(a, fresh = false) {
  noteUndo = fresh ? null : { before: cloneList(state.annotations), note: a.note || '' };
  state.noteFor = a;
  state.selected = a;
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
  if (noteUndo && (a.note || '') !== noteUndo.note) pushHistory(noteUndo.before);
  noteUndo = null;
  state.noteFor = null;
  noteBox.hidden = true;
  render();
  if (focusComment) comment.focus();
}

noteInput.addEventListener('input', () => {
  if (!state.noteFor) return;
  lastEdit = 'text';
  state.noteFor.note = noteInput.value;
  $('#noteLabel').textContent = labelOf(state.noteFor);
  render();
});
$('#noteDel').addEventListener('click', () => {
  const a = state.noteFor;
  if (!a) return;
  pushHistory();
  noteUndo = null;
  state.annotations = state.annotations.filter((b) => b !== a);
  state.selected = null;
  state.noteFor = null;
  noteBox.hidden = true;
  render();
  comment.focus();
});
noteMic.addEventListener('click', () => Voice.toggle(noteInput, noteMic));

// ---------------- фигуры: выбор, перемещение, растягивание ----------------
const RESIZABLE = new Set(['rect', 'blur', 'marker']);

function boxOf(a) {
  if (a.type === 'num') { const r = Math.max(10, a.width * 3); return { x: a.x - r, y: a.y - r, w: r * 2, h: r * 2 }; }
  if (a.type === 'pen') {
    let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity;
    for (const [x, y] of a.points) { x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y); }
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }
  return { x: Math.min(a.x1, a.x2), y: Math.min(a.y1, a.y2), w: Math.abs(a.x2 - a.x1), h: Math.abs(a.y2 - a.y1) };
}

// Ручки выделенной фигуры: концы стрелки, углы рамки, размытия и маркера.
function handlesOf(a) {
  if (a.type === 'arrow' || a.type === 'ruler') return [['p1', a.x1, a.y1], ['p2', a.x2, a.y2]];
  if (!RESIZABLE.has(a.type)) return [];
  const b = boxOf(a);
  return [['nw', b.x, b.y], ['ne', b.x + b.w, b.y], ['sw', b.x, b.y + b.h], ['se', b.x + b.w, b.y + b.h]];
}

function segDist(x, y, x1, y1, x2, y2) {
  const dx = x2 - x1; const dy = y2 - y1; const len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

// Верхняя фигура под курсором. Рамку, размытие и маркер берём за край, а внутри — только уже выделенную:
// иначе поверх большой области нельзя было бы нарисовать новую фигуру.
function shapeAt(x, y, tol) {
  for (let i = state.annotations.length - 1; i >= 0; i--) {
    const a = state.annotations[i];
    const t = tol + (a.width || 0) / 2;
    if (a.type === 'arrow' || a.type === 'ruler') { if (segDist(x, y, a.x1, a.y1, a.x2, a.y2) <= t) return a; continue; }
    if (a.type === 'num') { if (Math.hypot(x - a.x, y - a.y) <= Math.max(t, a.width * 3)) return a; continue; }
    if (a.type === 'pen') {
      const p = a.points;
      if (p.length === 1 && Math.hypot(x - p[0][0], y - p[0][1]) <= t) return a;
      for (let j = 1; j < p.length; j++) if (segDist(x, y, p[j - 1][0], p[j - 1][1], p[j][0], p[j][1]) <= t) return a;
      continue;
    }
    const b = boxOf(a);
    if (x < b.x - t || x > b.x + b.w + t || y < b.y - t || y > b.y + b.h + t) continue;
    const nearEdge = Math.min(Math.abs(x - b.x), Math.abs(x - b.x - b.w), Math.abs(y - b.y), Math.abs(y - b.y - b.h)) <= t;
    if (nearEdge || a === state.selected) return a;
  }
  return null;
}

function handleAt(a, x, y, tol) {
  for (const [name, hx, hy] of handlesOf(a)) if (Math.abs(x - hx) <= tol && Math.abs(y - hy) <= tol) return name;
  return null;
}

function moveShape(a, o, dx, dy) {
  if (a.type === 'num') { a.x = o.x + dx; a.y = o.y + dy; return; }
  if (a.type === 'pen') { a.points = o.points.map(([x, y]) => [x + dx, y + dy]); return; }
  a.x1 = o.x1 + dx; a.y1 = o.y1 + dy; a.x2 = o.x2 + dx; a.y2 = o.y2 + dy;
}

function resizeShape(a, o, handle, x, y) {
  if (handle === 'p1') { a.x1 = x; a.y1 = y; return; }
  if (handle === 'p2') { a.x2 = x; a.y2 = y; return; }
  const b = boxOf(o); // противоположный угол стоит на месте
  a.x1 = handle.includes('w') ? b.x + b.w : b.x;
  a.y1 = handle.includes('n') ? b.y + b.h : b.y;
  a.x2 = x; a.y2 = y;
}

// Пунктир и ручки выделенной фигуры — только в редакторе, в готовую картинку не попадают.
function drawSelection(ctx, a) {
  const k = 1 / ed.scale; // размеры в пикселях экрана, а не снимка
  const b = boxOf(a); const pad = 6 * k; const s = 10 * k;
  ctx.save();
  ctx.lineWidth = 1.5 * k;
  if (a.type !== 'arrow' && a.type !== 'ruler') {
    ctx.setLineDash([5 * k, 4 * k]);
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
    ctx.setLineDash([]);
  }
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = 'rgba(0,0,0,0.65)';
  for (const [, hx, hy] of handlesOf(a)) { ctx.fillRect(hx - s / 2, hy - s / 2, s, s); ctx.strokeRect(hx - s / 2, hy - s / 2, s, s); }
  ctx.restore();
}

function deleteSelected() {
  const a = state.selected;
  if (!a) return;
  if (state.noteFor) closeNote(false);
  pushHistory();
  state.annotations = state.annotations.filter((b) => b !== a);
  state.selected = null;
  render();
}

// ---------------- рисование ----------------
let shapeDrag = null; // { a, handle, from, orig, before, moved } — тянем готовую фигуру
const tolPx = () => Math.max(6, 8 / ed.scale);
const labelAt = (x, y) => state.hits.find((h) => x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h);

ed.canvas.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  if (state.noteFor) closeNote(false);
  const [x, y] = toImg(e);
  if (state.tool === 'pick') { pickColor(x, y); return; }
  const tol = tolPx();
  // ручка выделенной фигуры — растянуть; фигура или её номер — выделить и двигать (клик без движения — заметка)
  const handle = state.selected && handleAt(state.selected, x, y, tol);
  const label = handle ? null : labelAt(x, y);
  const a = handle ? state.selected : (label ? label.a : shapeAt(x, y, tol));
  if (a) {
    state.selected = a;
    shapeDrag = { a, handle: handle || null, from: [x, y], orig: JSON.parse(JSON.stringify(a)), before: cloneList(state.annotations), moved: false };
    render();
    return;
  }
  // пустое место — новая фигура
  state.selected = null;
  const width = strokeWidth();
  const color = toolColor();
  if (state.tool === 'num') {
    pushHistory();
    const pin = { type: 'num', x, y, color, width };
    state.annotations.push(pin);
    openNote(pin, true);
    return;
  }
  if (state.tool === 'pen') state.drawing = { type: 'pen', points: [[x, y]], color, width };
  else state.drawing = { type: state.tool, x1: x, y1: y, x2: x, y2: y, color, width };
  if (state.tool === 'ruler') state.drawing.scale = state.scaleFactor || 1;
  render();
});

// Пипетка: цвет точки исходного снимка (без разметки) → в буфер обмена.
function pickColor(x, y) {
  const [w, h] = imgSize(state.img);
  const c = ShotDraw.makeCanvas(1, 1);
  const cx = c.getContext('2d', { willReadFrequently: true });
  cx.drawImage(state.img, Math.min(w - 1, Math.floor(x)), Math.min(h - 1, Math.floor(y)), 1, 1, 0, 0, 1, 1);
  const d = cx.getImageData(0, 0, 1, 1).data;
  const hex = `#${[d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  api.invoke('clipboard:text', hex);
  showMsg(`Цвет ${hex} скопирован. Вставить — Ctrl+V.`, 'ok');
  const chip = document.createElement('span');
  chip.className = 'chip'; chip.style.background = hex;
  $('#msg').prepend(chip);
  setTool(state.prevTool || 'arrow');
  return hex;
}

window.addEventListener('mousemove', (e) => {
  if (state.mode !== 'edit') return;
  const [x, y] = toImg(e);
  if (shapeDrag) {
    const d = shapeDrag;
    if (!d.moved && Math.hypot(x - d.from[0], y - d.from[1]) * ed.scale < 3) return; // дрожание руки при клике
    d.moved = true;
    if (d.handle) resizeShape(d.a, d.orig, d.handle, x, y);
    else moveShape(d.a, d.orig, x - d.from[0], y - d.from[1]);
    render();
    return;
  }
  if (state.drawing) {
    if (state.drawing.type === 'pen') {
      const pts = state.drawing.points; const last = pts[pts.length - 1];
      if (Math.hypot(x - last[0], y - last[1]) > 1.5) pts.push([x, y]);
    } else { state.drawing.x2 = x; state.drawing.y2 = y; }
    // линейка сама выравнивается по горизонтали и вертикали, если рука ушла меньше чем на ~5°
    if (state.drawing.type === 'ruler') {
      const d = state.drawing; const dx = Math.abs(d.x2 - d.x1); const dy = Math.abs(d.y2 - d.y1);
      if (dy < dx * 0.09) d.y2 = d.y1; else if (dx < dy * 0.09) d.x2 = d.x1;
    }
    render();
    return;
  }
  if (e.target !== ed.canvas) return;
  if (state.tool === 'pick') { ed.canvas.style.cursor = ''; return; }
  // курсор подсказывает: над фигурой — двигать, над ручкой — растянуть
  const tol = tolPx();
  const h = state.selected && handleAt(state.selected, x, y, tol);
  let cur = '';
  if (h) cur = h === 'p1' || h === 'p2' ? 'grab' : (h === 'nw' || h === 'se' ? 'nwse-resize' : 'nesw-resize');
  else if (labelAt(x, y) || shapeAt(x, y, tol)) cur = 'move';
  ed.canvas.style.cursor = cur;
});

window.addEventListener('mouseup', () => {
  if (state.mode !== 'edit') return;
  if (shapeDrag) {
    const d = shapeDrag; shapeDrag = null;
    if (d.moved) { pushHistory(d.before); render(); return; }
    // просто клик по рамке, стрелке или метке — открыть её заметку
    if (ShotDraw.MARKABLE.has(d.a.type)) openNote(d.a); else render();
    return;
  }
  if (!state.drawing) return;
  const d = state.drawing; state.drawing = null;
  const tooSmall = d.type === 'pen' ? d.points.length < 2 : Math.hypot(d.x2 - d.x1, d.y2 - d.y1) < 4;
  if (tooSmall) { render(); return; }
  pushHistory();
  state.annotations.push(d);
  state.selected = d;
  render();
  if (d.type === 'rect' || d.type === 'arrow') openNote(d, true); // как в Snapik: нарисовал — сразу пишешь заметку
});

function setTool(t) {
  if (t === 'pick' && state.tool !== 'pick') state.prevTool = state.tool;
  state.tool = t;
  document.querySelectorAll('#tools [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  // если выбран инструмент из «Ещё», кнопка показывает его название и подсвечивается
  const inMenu = document.querySelector(`#moreMenu [data-tool="${t}"]`);
  $('#moreBtn').classList.toggle('active', Boolean(inMenu));
  $('#moreLabel').textContent = inMenu ? inMenu.dataset.name : 'Ещё';
  paintSwatches();
}
document.querySelectorAll('#tools [data-tool]').forEach((b) => b.addEventListener('click', () => { setTool(b.dataset.tool); closeMore(); }));

const moreMenu = $('#moreMenu');
function closeMore() { moreMenu.hidden = true; }
$('#moreBtn').addEventListener('click', (e) => { e.stopPropagation(); moreMenu.hidden = !moreMenu.hidden; });
moreMenu.addEventListener('click', () => closeMore()); // любой пункт закрывает список
window.addEventListener('mousedown', (e) => { if (!moreMenu.hidden && !e.target.closest('.more')) closeMore(); }, true);

const toolColor = () => (state.tool === 'marker' ? state.markerColor : state.color);
function paintSwatches() {
  const c = toolColor();
  document.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s.dataset.color === c));
}
function setColor(c) {
  if (state.tool === 'marker') state.markerColor = c; else state.color = c;
  paintSwatches();
}
const colorsBox = $('#colors');
for (const c of COLORS) {
  const s = document.createElement('div');
  s.className = 'swatch'; s.dataset.color = c; s.style.background = c; s.title = c;
  s.addEventListener('click', () => setColor(c));
  colorsBox.appendChild(s);
}
setColor(COLORS[0]);

// ---------------- отмена и повтор (Ctrl+Z / Ctrl+Y) ----------------
// Перед каждым изменением разметки запоминается весь список фигур: нарисовать, удалить, сдвинуть, растянуть,
// поменять заметку. Поэтому Ctrl+Z отменяет любое из этих действий, а Ctrl+Y возвращает отменённое.
const hist = { undo: [], redo: [] };
let lastEdit = null; // 'shape' или 'text': в поле, где только что печатали, Ctrl+Z отменяет набор текста
function cloneList(list) { return list.map((a) => JSON.parse(JSON.stringify(a))); }
function pushHistory(before = cloneList(state.annotations)) {
  hist.undo.push(before);
  if (hist.undo.length > 200) hist.undo.shift();
  hist.redo = [];
  lastEdit = 'shape';
}
function stepHistory(from, to) {
  if (state.noteFor) closeNote(false);
  if (!from.length) return;
  to.push(cloneList(state.annotations));
  state.annotations = from.pop();
  state.selected = null;
  render();
}
function undo() { stepHistory(hist.undo, hist.redo); }
function redo() { stepHistory(hist.redo, hist.undo); }
$('#undo').addEventListener('click', undo);

// ---------------- текст со снимка (OCR Windows, без интернета) ----------------
const linesWord = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'строка' : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'строки' : 'строк'));
async function ocrCopy() {
  if (!state.img || state.ocrBusy) return;
  state.ocrBusy = true;
  $('#ocrBtn').disabled = true;
  showMsg('Распознаю текст со снимка…');
  try {
    const png = await ShotDraw.encodePng(ShotDraw.ocrCanvas(state.img));
    const res = await api.invoke('ocr:copy', png);
    if (!res.ok) showMsg(`Не удалось распознать текст: ${res.error}`);
    else if (!res.lines) showMsg('Текста на снимке не нашлось.');
    else showMsg(`Текст со снимка скопирован: ${res.lines} ${linesWord(res.lines)}. Вставить — Ctrl+V.`, 'ok');
  } catch (err) {
    showMsg(`Не удалось распознать текст: ${err.message}`);
  } finally {
    state.ocrBusy = false;
    $('#ocrBtn').disabled = false;
  }
}
$('#ocrBtn').addEventListener('click', ocrCopy);

// ---------------- голос ----------------
let msgTimer;
function showMsg(text, kind = '') {
  const m = $('#msg');
  m.textContent = text;
  m.className = kind;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => { m.textContent = ''; m.className = ''; }, 6000);
}
Voice.onMessage((code) => showMsg(Voice.messageText(code)));
mic.addEventListener('click', () => Voice.toggle(comment, mic));
comment.addEventListener('input', () => { lastEdit = 'text'; });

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

// «Скопировать как картинку»: этот снимок с разметкой — в буфер как изображение (Figma, Telegram, MAX).
// Новый снимок при этом в очередь не попадает; у снимка из очереди сохраняются правки разметки.
async function copyImage() {
  if (state.saving || !state.img) return;
  state.saving = true;
  try {
    if (Voice.isActive()) await Voice.stop();
    if (state.noteFor) closeNote(false);
    const withCaption = localStorage.getItem('caption') !== '0'; // та же настройка, что у «скопировать всё»
    const canvas = ShotDraw.compose(state.img, state.annotations, null, comment.value.trim(), withCaption);
    const res = await api.invoke('clipboard:image', await ShotDraw.encodePng(canvas));
    if (!res.ok) { showMsg('Не удалось положить картинку в буфер: он занят другой программой. Попробуй ещё раз.'); state.saving = false; return; }
    const edit = state.editId ? { id: state.editId, width: ed.canvas.width, height: ed.canvas.height, annotations: state.annotations, comment: comment.value.trim() } : null;
    api.send('capture:hide');
    if (edit) await api.invoke('capture:save', edit);
  } catch (err) {
    showMsg(`Не удалось скопировать картинку: ${err.message}`);
    state.saving = false;
  }
}
$('#copyImgBtn').addEventListener('click', copyImage);

// ---------------- свернуть снимок и вернуться ----------------
// Окно снимка закрывает весь экран. «Свернуть» прячет его, ничего не сбрасывая: можно посмотреть другое окно
// и вернуться той же клавишей, что делает снимок. Если сворачивать нечего (область ещё не выделена) — просто отмена.
function hasWork() {
  return state.mode === 'edit' || (state.mode === 'select' && Boolean(sel.rect) && !sel.drag && sel.rect.w >= 5 && sel.rect.h >= 5);
}
function pauseCapture() {
  if (state.mode === 'idle' || state.saving) return;
  if (!hasWork()) { cancel(); return; }
  closeMore();
  if (Voice.isActive()) Voice.stop();
  api.send('capture:pause');
}
$('#pauseBtn').addEventListener('click', pauseCapture);
$('#selPause').addEventListener('click', pauseCapture);
api.on('capture:ask-pause', pauseCapture);
api.on('capture:resumed', async () => {
  if (state.mode === 'select') drawSelect(); else render();
  await nextFrame();
  api.send('capture:ready');
  window.focus();
  if (state.mode === 'edit') { if (state.noteFor) noteInput.focus(); else comment.focus(); }
});

function handleKey(e) {
  if (state.mode === 'idle') return;
  if (Keys.matches(e, state.voiceKey)) { e.preventDefault(); if (state.mode === 'edit') onVoiceKeyDown(e); return; }
  const inNote = e.target === noteInput;
  if (e.key === 'Escape') {
    e.preventDefault();
    if (!moreMenu.hidden) { closeMore(); return; }
    if (Voice.isActive()) { Voice.cancel(); return; } // Esc во время записи — только отменить запись
    if (inNote || state.noteFor) { closeNote(); return; }
    cancel();
    return;
  }
  if (state.mode === 'select') {
    if (e.key === 'Enter' && sel.rect && !sel.drag) { e.preventDefault(); confirmSel(); }
    if (e.code === 'Space' && !sel.rect && !sel.drag && state.lastRegion) { e.preventDefault(); useLastRegion(); }
    return;
  }
  if (state.mode !== 'edit') return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); done(); return; } // Ctrl+Enter — сохранить откуда угодно
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyC') { e.preventDefault(); copyImage(); return; }
  // Ctrl+Z / Ctrl+Y (и Ctrl+Shift+Z) — по физической клавише, чтобы работало и в русской раскладке
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.code === 'KeyZ' || e.code === 'KeyY')) {
    const field = inNote ? noteInput : (e.target === comment ? comment : null);
    if (field && field.value && lastEdit === 'text') return; // в поле с только что набранным текстом — отмена набора
    e.preventDefault();
    if (e.code === 'KeyY' || e.shiftKey) redo(); else undo();
    return;
  }
  if (inNote) {
    if (e.key === 'Enter') { e.preventDefault(); closeNote(); }
    return; // остальное — обычный ввод заметки
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); done(); return; }
  // Delete / Backspace — удалить выделенную фигуру (в поле комментария — только если оно пустое)
  if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected && !(e.target === comment && comment.value)) {
    e.preventDefault(); deleteSelected(); return;
  }
  if (e.target === comment) return; // остальные клавиши — обычный ввод текста
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.code === 'KeyT') { e.preventDefault(); ocrCopy(); return; }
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
  state.selected = null; state.lastRegion = null;
  hist.undo = []; hist.redo = []; lastEdit = null; noteUndo = null; shapeDrag = null;
  $('#lastHint').hidden = true;
  closeMore();
  if (state.tool === 'pick') setTool(state.prevTool || 'arrow');
  sel.rect = null; sel.drag = null;
  $('#selBar').hidden = true;
  sel.canvas.style.cursor = '';
  comment.value = '';
  noteInput.value = '';
  noteBox.hidden = true;
  $('#msg').textContent = ''; $('#msg').className = '';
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
  if (payload.scaleFactor) state.scaleFactor = payload.scaleFactor;
  const backKey = Keys.label(payload.captureKey || 'Control+Shift+S');
  document.querySelectorAll('.pauseKey').forEach((k) => { k.textContent = backKey; });
  const pauseTitle = `Свернуть снимок, чтобы посмотреть другое окно. Разметка сохранится. Вернуться — ${backKey}`;
  $('#pauseBtn').title = pauseTitle; $('#selPause').title = pauseTitle;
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
    state.lastRegion = fitRegion(payload.lastRegion);
    $('#lastHint').hidden = !state.lastRegion;
    // «Повторить прошлую область»: сразу в редактор с той же областью
    if (payload.autoRegion && state.lastRegion) cropAndEdit(state.lastRegion, true);
  }
  const tSetup = performance.now() - t0;
  await nextFrame();
  api.send('capture:ready');
  api.send('app:log', `init ipc=${tIpc}ms read=${Math.round(tRead || 0)}ms conv=${Math.round(tConv || 0)}ms setup=${Math.round(tSetup)}ms frame=${Math.round(performance.now() - t0 - tSetup)}ms`);
  window.focus();
  if (state.mode === 'edit') comment.focus();
});
