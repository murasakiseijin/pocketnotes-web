'use strict';
const byId = id => document.getElementById(id);
const show = message => { byId('status').textContent = message; };
const sheets = [];
let db, entries = [], folder = null, book = null, pageIndex = 0;
let trashOpen = false;
const expandedFolders = new Set();
let stroke, pointer, activePaper, recorder, pending = false;
let audioURLs = [];
const makePage = () => ({ text: '', strokes: [] });
let inkTool = 'normal';
let strokeBase, paintRequest, previewCanvas, eraseBuffer;
let inkSaveTimer, inkSaveDeadline;
const straightTools = new Set(['double', 'wave']);
let visibleEraser;
document.addEventListener('selectstart', event => {
  if (!byId('workspace').hidden && !byId('ink').hidden &&
      !event.target.closest('input, textarea, [contenteditable="true"]')) event.preventDefault();
});

function setPalette(open) {
  byId('pen-palette').hidden = !open;
  byId('palette-toggle').setAttribute('aria-expanded', String(open));
}
byId('palette-toggle').onclick = () => setPalette(byId('pen-palette').hidden);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !byId('pen-palette').hidden) {
    setPalette(false);
    byId('palette-toggle').focus();
  }
});

function syncEditorActions() {
  byId('add').hidden = !book;
  byId('page-list-toggle').hidden = !book;
  if (!book) setPageList(false);
  byId('palette-toggle').hidden = !book || byId('ink').hidden;
  if (byId('palette-toggle').hidden) setPalette(false);
}
function setPageList(open) {
  byId('page-list').hidden = !open;
  byId('page-list-toggle').setAttribute('aria-expanded', String(open));
  if (open) { setPalette(false); renderPageList(); }
}
byId('page-list-toggle').onclick = () => setPageList(byId('page-list').hidden);
byId('close-page-list').onclick = () => {
  setPageList(false);
  byId('page-list-toggle').focus();
};
function renderPageList() {
  const list = byId('page-items');
  list.replaceChildren();
  book.pages.forEach((target, index) => {
    const row = document.createElement('li');
    const label = 'ページ ' + (index + 1);
    const jump = button(label, () => {
      setPageList(false);
      if (byId('ink').hidden) showPanel('ink');
      goToPage(index);
      byId('page-list-toggle').focus({preventScroll:true});
    });
    jump.className = 'page-preview-button';
    const preview = document.createElement('span');
    preview.className = 'page-preview';
    preview.setAttribute('aria-hidden', 'true');
    const thumbnail = document.createElement('canvas');
    thumbnail.width = 192;
    thumbnail.height = 240;
    const previewContext = thumbnail.getContext('2d');
    if (previewContext) {
      previewContext.scale(thumbnail.width / 960, thumbnail.height / 1200);
      for (const line of target.strokes) draw(previewContext, line);
    }
    preview.append(thumbnail);
    for (const box of target.boxes ?? []) {
      const text = document.createElement('span');
      text.className = 'page-preview-text';
      text.style.left = box.x + '%';
      text.style.top = box.y + '%';
      text.textContent = box.text;
      preview.append(text);
    }
    if (target.text && !target.strokes.length && !target.boxes?.length) {
      const text = document.createElement('span');
      text.className = 'page-preview-body';
      text.textContent = target.text;
      preview.append(text);
    }
    jump.prepend(preview);
    jump.dataset.pageIndex = index;
    if (index === pageIndex) jump.setAttribute('aria-current', 'page');
    const remove = button('削除', () => {
      if (book.pages.length <= 1 || !confirm(label + 'を削除しますか？ この操作は取り消せません。')) return;
      discardStroke();
      book.pages.splice(index, 1);
      const next = Math.min(pageIndex - (index < pageIndex ? 1 : 0), book.pages.length - 1);
      rebuildSheets();
      goToPage(next);
      renderPageList();
      changed();
      show(label + 'を削除しました。');
    });
    remove.disabled = book.pages.length <= 1;
    remove.setAttribute('aria-label', label + 'を削除');
    row.append(jump, remove);
    list.append(row);
  });
}
const newID = () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
const page = () => book.pages[pageIndex];

function setSidebar(open) {
  const toggle = byId('sidebar-toggle');
  const label = open ? 'フォルダ一覧を隠す' : 'フォルダ一覧を表示';
  byId('library').hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', label);
  toggle.title = label;
}
byId('sidebar-toggle').onclick = () => setSidebar(byId('library').hidden);

function save() {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('library', 'readwrite');
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
    transaction.objectStore('library').put(entries, 'entries');
  });
}
function changed() {
  clearTimeout(inkSaveTimer);
  clearTimeout(inkSaveDeadline);
  inkSaveTimer = inkSaveDeadline = undefined;
  save().catch(error => show('保存できませんでした。バックアップをお試しください。 ' + error.message));
}
function scheduleInkSave() {
  clearTimeout(inkSaveTimer);
  inkSaveTimer = setTimeout(changed, 220);
  inkSaveDeadline ??= setTimeout(changed, 1200);
}
function flushInkSave() {
  if (inkSaveTimer !== undefined) changed();
}
window.addEventListener('pagehide', flushInkSave);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushInkSave();
});
function button(label, action) {
  const element = document.createElement('button');
  element.textContent = label;
  element.onclick = action;
  return element;
}
function renderLibrary() {
  byId('shelf-title').textContent = trashOpen ? 'ゴミ箱' : 'ライブラリ';
  byId('create').hidden = trashOpen;
  byId('library-menu').hidden = trashOpen;
  byId('exit-trash').hidden = !trashOpen;
  byId('destination').textContent = '追加先：' + (folder?.name ?? '最上位');
  const items = byId('items');
  items.replaceChildren();
  const children = new Map();
  for (const item of entries) {
    if (item.trashed) continue;
    if (!children.has(item.parent)) children.set(item.parent, []);
    children.get(item.parent).push(item);
  }
  const visible = trashOpen ? entries.filter(item => item.trashed && !hasTrashedAncestor(item))
    : children.get(null) ?? [];
  byId('empty').hidden = visible.length > 0;
  byId('empty').textContent = trashOpen ? 'ゴミ箱は空です。' : 'フォルダやノートを追加できます。';
  function appendRows(list, rows, depth) {
    for (const item of rows) {
    const row = document.createElement('li');
    const line = document.createElement('div');
    line.className = 'outline-row';
    line.style.setProperty('--depth', Math.min(depth, 8));
    const isFolder = item.type === 'folder';
    const expanded = expandedFolders.has(item.id);
    const title = button(item.name, () => {
      if (isFolder) {
        folder = item;
        if (expanded) expandedFolders.delete(item.id);
        else expandedFolders.add(item.id);
      } else {
        discardStroke(); book = item; pageIndex = 0; showPanel('ink'); renderBook();
      }
      renderLibrary();
      if (isFolder) document.getElementById('outline-' + item.id)?.focus();
      else byId('sidebar-toggle').focus();
    });
    title.id = 'outline-' + item.id;
    title.className = 'outline-title';
    if (isFolder && !trashOpen) title.setAttribute('aria-expanded', String(expanded));
    if (!trashOpen && (isFolder ? folder === item : book === item)) title.setAttribute('aria-current', 'true');
    title.disabled = trashOpen;
    const action = button(trashOpen ? '元に戻す' : 'ゴミ箱へ', () => {
      if (!trashOpen && !confirm('「' + item.name + '」' +
        (item.type === 'folder' ? 'とその中身' : '') + 'をゴミ箱へ移しますか？')) return;
      item.trashed = !trashOpen;
      if (folder?.trashed || (folder && hasTrashedAncestor(folder))) folder = null;
      if (book?.trashed || (book && hasTrashedAncestor(book))) {
        discardStroke();
        book = null;
        byId('workspace').hidden = true;
        byId('welcome').hidden = false;
        syncEditorActions();
      }
      changed();
      renderLibrary();
    });
    action.className = 'outline-action';
    action.setAttribute('aria-label', item.name + 'を' + (trashOpen ? '元に戻す' : 'ゴミ箱へ移す'));
    line.append(title, action);
    row.append(line);
    list.append(row);
    if (!trashOpen && isFolder && expanded && children.has(item.id)) {
      const nested = document.createElement('ul');
      row.append(nested);
      appendRows(nested, children.get(item.id), depth + 1);
    }
    }
  }
  appendRows(items, visible, 0);
}
function hasTrashedAncestor(item) {
  for (let parent = entries.find(entry => entry.id === item.parent); parent;
    parent = entries.find(entry => entry.id === parent.parent)) {
    if (parent.trashed) return true;
  }
  return false;
}
byId('root').onclick = () => {
  folder = null;
  byId('library-menu').open = false;
  renderLibrary();
};
byId('trash').onclick = () => {
  trashOpen = true;
  byId('library-menu').open = false;
  renderLibrary();
};
byId('exit-trash').onclick = () => { trashOpen = false; renderLibrary(); };
byId('back').onclick = () => {
  discardStroke();
  book = null;
  byId('workspace').hidden = true;
  byId('welcome').hidden = false;
  syncEditorActions();
  setSidebar(true);
  renderLibrary();
};
function showPanel(panel) {
  discardStroke();
  for (const control of document.querySelectorAll('[data-panel]')) {
    const selected = control.dataset.panel === panel;
    control.setAttribute('aria-pressed', String(selected));
    byId(control.dataset.panel).hidden = !selected;
  }
  if (panel === 'ink' && book) sheets[pageIndex]?.frame.scrollIntoView({block:'nearest'});
  syncEditorActions();
}
for (const control of document.querySelectorAll('[data-panel]')) {
  control.onclick = () => showPanel(control.dataset.panel);
}
function draw(ctx, line) {
  const [first, ...rest] = line.points;
  if (!first) return;
  ctx.strokeStyle = ctx.fillStyle = line.color;
  ctx.save();
  ctx.globalCompositeOperation = line.style === 'eraser' ? 'destination-out' : 'source-over';
  ctx.globalAlpha = line.style === 'marker' ? .32 : 1;
  ctx.lineWidth = line.style === 'marker' ? line.width * 5 : line.width;
  ctx.lineCap = ctx.lineJoin = 'round';
  if (!rest.length) {
    ctx.beginPath(); ctx.arc(first.x, first.y, ctx.lineWidth / 2, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    return;
  }
  if (line.style === 'double' || line.style === 'wave') {
    const gap = Math.max(4, line.width);
    for (const side of line.style === 'double' ? [-1, 1] : [0]) {
      let distance = 0, previous = first, started = false;
      ctx.beginPath();
      for (const end of rest) {
        const dx = end.x - previous.x, dy = end.y - previous.y;
        const length = Math.hypot(dx, dy);
        if (!length) continue;
        const steps = Math.min(1024, Math.ceil(length / 3));
        for (let step = 0; step <= steps; step++) {
          const portion = step / steps;
          const offset = side ? side * gap : gap * Math.sin((distance + portion * length) * Math.PI / 10);
          const x = previous.x + dx * portion - dy / length * offset;
          const y = previous.y + dy * portion + dx / length * offset;
          if (started) ctx.lineTo(x, y);
          else { ctx.moveTo(x, y); started = true; }
        }
        distance += length;
        previous = end;
      }
      ctx.stroke();
    }
  } else {
    ctx.beginPath(); ctx.moveTo(first.x, first.y);
    for (const point of rest) ctx.lineTo(point.x, point.y);
    ctx.stroke();
  }
  ctx.restore();
}
function redraw(index = pageIndex) {
  const { paper } = sheets[index];
  const ctx = paper.getContext('2d');
  ctx.clearRect(0, 0, paper.width, paper.height);
  if (activePaper === paper && strokeBase) ctx.drawImage(strokeBase, 0, 0);
  else for (const line of book.pages[index].strokes) draw(ctx, line);
  if (stroke && activePaper === paper) draw(ctx, stroke);
}
function paintStroke(index) {
  if (stroke.style === 'eraser') {
    redraw(index);
    return;
  }
  const ctx = previewCanvas.getContext('2d');
  ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
  draw(ctx, stroke);
}
function renderPage() {
  byId('page').textContent = (pageIndex + 1) + ' / ' + book.pages.length;
  byId('page-total').textContent = book.pages.length;
  if (!byId('page-list').hidden) {
    for (const control of byId('page-items').querySelectorAll('[data-page-index]')) {
      if (Number(control.dataset.pageIndex) === pageIndex) control.setAttribute('aria-current', 'page');
      else control.removeAttribute('aria-current');
    }
  }
}
function appendSheet(index) {
  const frame = document.createElement('div');
  frame.className = 'sheet';
  const number = document.createElement('div');
  number.className = 'sheet-number';
  number.textContent = 'ページ ' + (index + 1);
  const surface = document.createElement('div');
  surface.className = 'sheet-surface';
  surface.style.touchAction = 'none';
  const paper = document.createElement('canvas');
  paper.style.touchAction = 'none';
  paper.width = 960;
  paper.height = 1200;
  paper.setAttribute('aria-label', '手書きページ ' + (index + 1));
  const layer = document.createElement('div');
  layer.className = 'text-boxes';
  const ring = document.createElement('div');
  ring.className = 'eraser-ring';
  ring.hidden = true;
  ring.setAttribute('aria-hidden', 'true');
  surface.append(paper, layer, ring);
  frame.append(number, surface);
  const target = book.pages[index];
  if (target.text) {
    const previousText = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '以前の文字入力';
    const input = document.createElement('textarea');
    input.rows = 5;
    input.value = target.text;
    input.setAttribute('aria-label', 'ページ ' + (index + 1) + ' の以前の文字入力');
    input.oninput = () => { target.text = input.value; changed(); };
    previousText.append(summary, input);
    frame.append(previousText);
  }
  byId('sheets').append(frame);
  sheets.push({frame, paper, layer});
  bindPaper(paper, ring, index);
  renderTextBoxes(index);
  redraw(index);
}
function renderTextBoxes(index = pageIndex) {
  const target = book.pages[index];
  const {layer} = sheets[index];
  layer.replaceChildren();
  for (const box of target.boxes ?? []) {
    const frame = document.createElement('div');
    frame.className = 'text-box';
    const input = document.createElement('textarea');
    input.setAttribute('aria-label', '文字枠の本文');
    input.value = box.text;
    input.placeholder = '文字を入力';
    input.onpointerdown = event => {
      if (event.pointerType === 'pen' && document.activeElement !== input) event.preventDefault();
    };
    input.oninput = () => { box.text = input.value; changed(); };
    const move = button('移動', () => {});
    move.setAttribute('aria-label', '文字枠を移動。ドラッグまたは矢印キー');
    const position = () => {
      frame.style.left = box.x + '%';
      frame.style.top = box.y + '%';
    };
    const place = (x, y) => {
      box.x = Math.max(0, Math.min(60, x));
      box.y = Math.max(0, Math.min(88, y));
      position();
    };
    let drag;
    move.onpointerdown = event => {
      if (event.button !== 0 || drag) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, bx: box.x, by: box.y };
      move.setPointerCapture(event.pointerId);
    };
    move.onpointermove = event => {
      if (drag?.id !== event.pointerId) return;
      const bounds = layer.getBoundingClientRect();
      place(drag.bx + 100 * (event.clientX - drag.x) / bounds.width,
        drag.by + 100 * (event.clientY - drag.y) / bounds.height);
    };
    move.onpointerup = move.onpointercancel = move.onlostpointercapture = event => {
      if (drag?.id !== event.pointerId) return;
      drag = undefined;
      changed();
    };
    move.onkeydown = event => {
      const offsets = { ArrowLeft: [-2, 0], ArrowRight: [2, 0], ArrowUp: [0, -2], ArrowDown: [0, 2] };
      const offset = offsets[event.key];
      if (!offset) return;
      event.preventDefault();
      place(box.x + offset[0], box.y + offset[1]);
      changed();
    };
    const remove = button('削除', () => {
      if (!confirm('この文字枠を削除しますか？')) return;
      target.boxes = target.boxes.filter(item => item !== box);
      renderTextBoxes(index);
      changed();
    });
    const tools = document.createElement('div');
    tools.className = 'box-tools';
    tools.append(move, remove);
    frame.append(tools, input);
    position();
    layer.append(frame);
  }
}
byId('add-box').onclick = () => {
  const target = page();
  target.boxes ??= [];
  target.boxes.push({ x: 8, y: 8 + (target.boxes.length % 8) * 8, text: '' });
  renderTextBoxes();
  sheets[pageIndex].layer.lastElementChild.querySelector('textarea').focus();
  changed();
};
const inkColors = { normal: '#183d54', marker: '#ffdf35', double: '#c03754', wave: '#276da9' };
const inkWidthKey = 'pocketnotes.ink-widths';
const inkWidths = { normal: 3, marker: 3, double: 3, wave: 3, eraser: 32 };
try {
  const stored = JSON.parse(localStorage.getItem(inkWidthKey) ?? '{}');
  for (const tool of Object.keys(inkWidths)) {
    const width = stored?.[tool];
    const [min, max] = tool === 'eraser' ? [4, 160] : [1, 12];
    if (Number.isInteger(width) && width >= min && width <= max) inkWidths[tool] = width;
  }
} catch { /* Use defaults when browser storage is unavailable. */ }
function rememberWidth(tool, value) {
  inkWidths[tool] = Number(value);
  try { localStorage.setItem(inkWidthKey, JSON.stringify(inkWidths)); }
  catch { /* Keep the setting for the open session. */ }
}
function syncInkWidths() {
  if (inkTool !== 'eraser') byId('width').value = inkWidths[inkTool];
  byId('erase-size').value = inkWidths.eraser;
  byId('erase-value').value = inkWidths.eraser;
}
syncInkWidths();
const inkButtons = document.querySelectorAll('[data-ink-tool]');
for (const control of inkButtons) control.onclick = () => {
  discardStroke();
  const tool = control.dataset.inkTool;
  if (tool !== inkTool && tool !== 'eraser') byId('color').value = inkColors[tool];
  inkTool = tool;
  syncInkWidths();
  for (const button of inkButtons) button.setAttribute('aria-pressed', String(button === control));
  byId('ink-color').hidden = byId('ink-width').hidden = tool === 'eraser';
  byId('erase-width').hidden = tool !== 'eraser';
  redraw();
};
byId('width').oninput = event => {
  if (inkTool !== 'eraser') rememberWidth(inkTool, event.target.value);
};
byId('erase-size').oninput = event => {
  rememberWidth('eraser', event.target.value);
  byId('erase-value').value = event.target.value;
};
function renderAudio() {
  const target = book;
  const list = byId('audio');
  list.replaceChildren();
  audioURLs.forEach(url => URL.revokeObjectURL(url));
  audioURLs = [];
  for (const item of book.recordings) {
    const row = document.createElement('div');
    const player = document.createElement('audio');
    const link = document.createElement('a');
    const url = URL.createObjectURL(item.blob);
    audioURLs.push(url);
    player.src = link.href = url;
    player.controls = true;
    player.preload = 'none';
    link.download = 'recording-' + item.time + (item.blob.type.includes('mp4') ? '.m4a' : item.blob.type.includes('ogg') ? '.ogg' : '.webm');
    link.textContent = new Date(item.time).toLocaleString('ja-JP') + ' の録音を書き出す';
    const remove = button('録音を削除', async () => {
      if (pending || recorder || !confirm('この録音を削除しますか？')) return;
      const index = target.recordings.indexOf(item);
      if (index < 0) return;
      remove.disabled = true;
      target.recordings.splice(index, 1);
      try {
        await save();
        if (target === book) renderAudio();
        show('録音を削除しました。');
      } catch {
        target.recordings.splice(index, 0, item);
        if (target === book) renderAudio();
        show('録音を削除できませんでした。');
      }
    });
    row.append(player, link, remove);
    list.append(row);
  }
}
function renderBook() {
  setPalette(false);
  setPageList(false);
  syncEditorActions();
  setSidebar(false);
  byId('welcome').hidden = true;
  byId('workspace').hidden = false;
  byId('title').textContent = book.name;
  byId('transcript').value = book.transcript;
  byId('summary').value = book.summary;
  rebuildSheets();
  renderPage();
  renderAudio();
  window.scrollTo(0, 0);
}
function rebuildSheets() {
  byId('sheets').replaceChildren();
  sheets.length = 0;
  book.pages.forEach((_, index) => appendSheet(index));
}
function discardStroke() {
  if (visibleEraser) visibleEraser.hidden = true;
  const activePointer = pointer;
  const paper = activePaper;
  pointer = stroke = undefined;
  activePaper = undefined;
  strokeBase = undefined;
  if (previewCanvas) previewCanvas.hidden = true;
  if (paintRequest !== undefined) cancelAnimationFrame(paintRequest);
  paintRequest = undefined;
  if (typeof activePointer === 'number' && paper.hasPointerCapture(activePointer)) paper.releasePointerCapture(activePointer);
}
function showEraser(event, bounds, paper, eraserRing) {
  if (event.pointerType !== 'pen' || inkTool !== 'eraser') return;
  if (visibleEraser && visibleEraser !== eraserRing) visibleEraser.hidden = true;
  visibleEraser = eraserRing;
  const x = (event.clientX - bounds.left) / bounds.width;
  const y = (event.clientY - bounds.top) / bounds.height;
  eraserRing.hidden = x < 0 || x > 1 || y < 0 || y > 1;
  eraserRing.style.left = x * 100 + '%';
  eraserRing.style.top = y * 100 + '%';
  eraserRing.style.width = (stroke?.width ?? Number(byId('erase-size').value)) / paper.width * 100 + '%';
}
function bindPaper(paper, eraserRing, index) {
paper.oncontextmenu = paper.onselectstart = event => event.preventDefault();
paper.onpointerleave = () => { eraserRing.hidden = true; };
function point(event, bounds) {
  return { x: (event.clientX - bounds.left) * paper.width / bounds.width,
    y: (event.clientY - bounds.top) * paper.height / bounds.height };
}
paper.onpointerdown = event => {
  if (!book || event.pointerType !== 'pen' || ![-1, 0].includes(event.button) || pointer !== undefined) return;
  event.preventDefault();
  setPalette(false);
  document.getSelection()?.removeAllRanges();
  if (pageIndex !== index) {
    pageIndex = index;
    renderPage();
  }
  pointer = event.pointerId;
  activePaper = paper;
  if (typeof pointer === 'number') {
    try { paper.setPointerCapture(pointer); } catch { /* Keep drawing within the canvas. */ }
  }
  const position = point(event, paper.getBoundingClientRect());
  const erasing = inkTool === 'eraser';
  if (erasing) {
    eraseBuffer ??= document.createElement('canvas');
    if (eraseBuffer.width !== paper.width) eraseBuffer.width = paper.width;
    if (eraseBuffer.height !== paper.height) eraseBuffer.height = paper.height;
    const base = eraseBuffer.getContext('2d');
    if (base) {
      base.clearRect(0, 0, paper.width, paper.height);
      base.drawImage(paper, 0, 0);
      strokeBase = eraseBuffer;
    }
  } else {
    if (!previewCanvas) {
      previewCanvas = document.createElement('canvas');
      previewCanvas.className = 'stroke-preview';
      previewCanvas.setAttribute('aria-hidden', 'true');
    }
    if (previewCanvas.width !== paper.width) previewCanvas.width = paper.width;
    if (previewCanvas.height !== paper.height) previewCanvas.height = paper.height;
    if (previewCanvas.parentElement !== paper.parentElement) paper.parentElement.append(previewCanvas);
    previewCanvas.hidden = false;
  }
  stroke = { color: erasing ? '#000000' : byId('color').value,
    width: Number(byId(erasing ? 'erase-size' : 'width').value), style: inkTool, points: [position] };
  showEraser(event, paper.getBoundingClientRect(), paper, eraserRing);
  paintStroke(index);
};
paper.onpointermove = event => {
  const bounds = paper.getBoundingClientRect();
  showEraser(event, bounds, paper, eraserRing);
  if (event.pointerId !== pointer || activePaper !== paper) return;
  if (straightTools.has(stroke.style)) {
    stroke.points[1] = point(event, bounds);
  } else {
    const samples = event.getCoalescedEvents?.();
    for (const sample of samples?.length ? samples : [event]) stroke.points.push(point(sample, bounds));
  }
  if (paintRequest === undefined) paintRequest = requestAnimationFrame(() => {
    paintRequest = undefined;
    if (activePaper === paper) paintStroke(index);
  });
};
function finishStroke() {
  const completed = stroke;
  if (completed.style === 'eraser') redraw(index);
  else draw(paper.getContext('2d'), completed);
  discardStroke();
  book.pages[index].strokes.push(completed);
  scheduleInkSave();
}
paper.onpointerup = event => {
  if (event.pointerId !== pointer || activePaper !== paper) return;
  const end = point(event, paper.getBoundingClientRect());
  const last = stroke.points.at(-1);
  if (straightTools.has(stroke.style)) stroke.points[1] = end;
  else if (end.x !== last.x || end.y !== last.y) stroke.points.push(end);
  finishStroke();
};
paper.onpointercancel = event => {
  if (event.pointerId === pointer && activePaper === paper) {
    if (stroke.points.length > 1) finishStroke();
    else { discardStroke(); redraw(index); }
  }
};
paper.onlostpointercapture = event => {
  // A late release from the previous stroke must not cancel a new capture.
  if (!paper.hasPointerCapture(event.pointerId)) paper.onpointercancel(event);
};
// Some iPad styluses identify themselves through Touch.touchType rather than Pointer Events.
for (const [phase, handler] of [
  ['start', 'onpointerdown'], ['move', 'onpointermove'],
  ['end', 'onpointerup'], ['cancel', 'onpointercancel']
]) {
  paper.addEventListener('touch' + phase, event => {
    const touches = Array.from(event.changedTouches);
    const touch = touches.find(item => item.touchType === 'stylus')
      ?? (byId('compat-ink').checked && (phase !== 'start' || event.touches.length === 1)
        ? touches.find(item => phase === 'start' || pointer === 'stylus-' + item.identifier) : undefined);
    if (!touch) return;
    if (event.cancelable) event.preventDefault();
    const id = 'stylus-' + touch.identifier;
    if (phase === 'start' ? pointer !== undefined : pointer !== id) return;
    paper[handler]({pointerId:id, pointerType:'pen', button:0,
      clientX:touch.clientX, clientY:touch.clientY, preventDefault() {}});
  }, {passive:false});
}
}
byId('create').onsubmit = event => {
  event.preventDefault();
  if (!db || trashOpen) return;
  const name = byId('name').value.trim();
  if (!name) return;
  const type = event.submitter?.value ?? 'book';
  const entry = { id: newID(), type, name, parent: folder?.id ?? null };
  if (type === 'book') Object.assign(entry, { pages: [makePage()], recordings: [], transcript: '', summary: '' });
  entries.push(entry);
  if (folder) expandedFolders.add(folder.id);
  byId('name').value = '';
  if (type === 'book') { discardStroke(); book = entry; pageIndex = 0; showPanel('ink'); renderBook(); }
  renderLibrary();
  changed();
};
function goToPage(index) {
  discardStroke();
  pageIndex = index;
  renderPage();
  if (!byId('ink').hidden) sheets[index].frame.scrollIntoView({block:'start'});
}
byId('add').onclick = () => {
  if (!book) return;
  discardStroke();
  book.pages.push(makePage());
  const index = book.pages.length - 1;
  appendSheet(index);
  setPageList(false);
  if (byId('ink').hidden) showPanel('ink');
  goToPage(index);
  changed();
  show('ページ ' + (index + 1) + ' を追加しました。');
};
let scrollPending = false;
window.addEventListener('scroll', () => {
  if (scrollPending || !book || byId('ink').hidden) return;
  scrollPending = true;
  requestAnimationFrame(() => {
    scrollPending = false;
    if (!book || pointer !== undefined || byId('ink').hidden) return;
    const midpoint = window.innerHeight / 2;
    const index = sheets.findIndex(({frame}) => {
      const rect = frame.getBoundingClientRect();
      return rect.top <= midpoint && rect.bottom > midpoint;
    });
    if (index >= 0 && index !== pageIndex) {
      pageIndex = index;
      renderPage();
    }
  });
}, {passive:true});
byId('undo').onclick = () => {
  discardStroke();
  page().strokes.pop();
  redraw();
  changed();
};
for (const key of ['transcript', 'summary']) byId(key).oninput = event => { book[key] = event.target.value; changed(); };
byId('copy').onclick = async () => {
  if (!book.transcript.trim()) return show('文字起こしを入力してください。');
  try {
    await navigator.clipboard.writeText('次の文字起こしを要点・決定事項・やることに分けて日本語で要約してください。不明な点は補わないでください。\n\n' + book.transcript);
    show('要約依頼文をコピーしました。');
  } catch { show('コピーできませんでした。文字起こし欄から手動でコピーしてください。'); }
};
byId('record').onclick = async () => {
  if (pending || recorder) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return show('録音にはHTTPSと対応ブラウザが必要です。');
  const target = book;
  const chunks = [];
  let stream, failed = false;
  pending = true;
  byId('record').disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const current = new MediaRecorder(stream);
    current.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    current.onerror = () => { failed = true; show('録音中にエラーが発生しました。'); };
    current.onstop = async () => {
      stream.getTracks().forEach(track => track.stop());
      try {
        if (failed || !chunks.length) return show('録音を保存できませんでした。');
        target.recordings.push({ time: Date.now(), blob: new Blob(chunks, { type: current.mimeType || chunks[0].type }) });
        if (target === book) renderAudio();
        await save();
        show('「' + target.name + '」に録音を保存しました。');
      } catch { show('録音を端末に保存できませんでした。録音の書き出しをお試しください。'); }
      finally {
        recorder = null;
        byId('record').disabled = false;
        byId('stop').disabled = true;
        byId('stop').hidden = true;
      }
    };
    current.start(1000);
    recorder = current;
    byId('stop').hidden = false;
    byId('stop').disabled = false;
    show('「' + target.name + '」に録音中です。アプリを開いたままにしてください。');
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop());
    byId('record').disabled = false;
    show('録音を開始できませんでした。 ' + error.message);
  } finally { pending = false; }
};
byId('stop').onclick = () => {
  if (recorder?.state === 'recording') { byId('stop').disabled = true; recorder.stop(); }
};
const blobData = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.split(',')[1]);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});
byId('export').onclick = async () => {
  if (!db || pending || recorder) return show('録音を停止し、保存が終わってから書き出してください。');
  try {
    const snapshot = structuredClone(entries);
    for (const item of snapshot.filter(item => item.type === 'book')) {
      item.recordings = await Promise.all(item.recordings.map(async ({ time, blob }) => ({ time, mime: blob.type, data: await blobData(blob) })));
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, entries: snapshot })], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url; link.download = 'pocketnotes-backup.json';
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) { show('バックアップを書き出せませんでした。 ' + error.message); }
};
function restore(data) {
  if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error('対応していない形式です。');
  const items = new Map();
  for (const item of data.entries) {
    if (!item || typeof item.id !== 'string' || items.has(item.id) || typeof item.name !== 'string' ||
        !['folder', 'book'].includes(item.type)) throw new Error('ノートの形式が不正です。');
    items.set(item.id, item);
  }
  const ids = new Map([...items.keys()].map(id => [id, newID()]));
  return [...items.values()].map(item => {
    const visited = new Set([item.id]);
    for (let parent = item.parent; parent !== null; parent = items.get(parent).parent) {
      if (visited.has(parent) || items.get(parent)?.type !== 'folder') throw new Error('フォルダ階層が不正です。');
      visited.add(parent);
    }
    const result = { id: ids.get(item.id), type: item.type, name: item.name, parent: ids.get(item.parent) ?? null, trashed: item.trashed === true };
    if (item.type === 'folder') return result;
    if (!Array.isArray(item.pages) || !item.pages.length || !Array.isArray(item.recordings) ||
        typeof item.transcript !== 'string' || typeof item.summary !== 'string') throw new Error('ページの形式が不正です。');
    const pages = item.pages.map(({ text, strokes, boxes = [] }) => {
      if (typeof text !== 'string' || !Array.isArray(strokes) || strokes.some(line =>
        !line || !/^#[\da-f]{6}$/i.test(line.color) || !Number.isFinite(line.width) || line.width < 1 ||
        line.width > (line.style === 'eraser' ? 160 : 12) ||
        (line.style !== undefined && line.style !== 'eraser' && !Object.hasOwn(inkColors, line.style)) ||
        !Array.isArray(line.points) || line.points.some(p => !Number.isFinite(p?.x) || !Number.isFinite(p?.y)))) throw new Error('筆跡の形式が不正です。');
      if (!Array.isArray(boxes) || boxes.some(box => typeof box?.text !== 'string' ||
        !Number.isFinite(box.x) || box.x < 0 || box.x > 60 ||
        !Number.isFinite(box.y) || box.y < 0 || box.y > 88)) throw new Error('文字枠の形式が不正です。');
      return { text, strokes, boxes };
    });
    const recordings = item.recordings.map(({ time, mime, data }) => {
      if (!Number.isFinite(time) || typeof mime !== 'string' || typeof data !== 'string') throw new Error('録音の形式が不正です。');
      return { time, blob: new Blob([Uint8Array.from(atob(data), character => character.charCodeAt(0))], { type: mime }) };
    });
    return { ...result, pages, recordings, transcript: item.transcript, summary: item.summary };
  });
}
byId('import').onclick = () => { if (db) byId('file').click(); };
byId('file').onchange = async event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  try {
    const additions = restore(JSON.parse(await file.text()));
    entries.push(...additions);
    try { await save(); }
    catch (error) {
      const ids = new Set(additions.map(item => item.id));
      entries = entries.filter(item => !ids.has(item.id));
      changed();
      throw error;
    }
    renderLibrary();
    show(additions.length + '件を追加しました。');
  } catch (error) { show('読み込めませんでした。 ' + error.message); }
};
const request = indexedDB.open('pocketnotes-web', 1);
request.onupgradeneeded = () => request.result.createObjectStore('library');
request.onerror = () => show('端末の保存領域を開けませんでした。');
request.onsuccess = () => {
  const database = request.result;
  const read = database.transaction('library').objectStore('library').get('entries');
  read.onsuccess = () => { entries = read.result ?? []; db = database; renderLibrary(); };
  read.onerror = () => show('保存済みのノートを読み込めませんでした。');
};
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => show('オフライン起動の準備ができませんでした。'));
}
