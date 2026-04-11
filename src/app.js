// Application state, navigation, and UI wiring.
//
// Zoom design:
//  - No canvas transforms for zoom. Every zoom is an immediate commit: new
//    epoch, repaint from cache, new tiles stream in.
//  - Wheel zoom: accumulate zoom state each event, commit 100 ms after
//    scrolling stops so tiles only load once per scroll burst.
//  - Discrete zoom (buttons, dblclick): immediate commit.
//
// Pan design:
//  - Pan updates panX/panY (integer world-pixel offset) + CSS translate.
//  - RAF resets CSS translate, repaints canvas at new pan position from cache.
//  - MARGIN=2 buffer tiles keep edges filled during pan.

import { Renderer } from './renderer.js';
import { dd_add } from './precision.js';

// ── State ─────────────────────────────────────────────────────────────────────

// Complex coordinate at world-pixel (0, 0). DD precision. Pan-independent.
// Changes only on zoom or resize.
let world_origin_re = [-0.5, 0.0];
let world_origin_im = [ 0.0, 0.0];

let zoom_factor = 1.0;
let max_iter = 100;
let canvas_w = 1;
let canvas_h = 1;

// Smooth wheel-zoom preview state
let renderEpochZoom = 1.0;  // zoom_factor at last render() call
let displayScale    = 1.0;  // zoom_factor / renderEpochZoom — draw-time multiplier
let focusCx         = 0;    // screen coords of last wheel focus
let focusCy         = 0;

// Integer world-pixel offset of viewport top-left.
let panX = 0;
let panY = 0;

function pixelSize() {
  return 4.0 / zoom_factor / canvas_w;
}

function maxIter() {
  return Math.min(Math.floor(100 + 50 * Math.log2(Math.max(zoom_factor, 1))), 5000);
}

// ── Renderer ──────────────────────────────────────────────────────────────────

const canvas = document.getElementById('canvas');
const renderer = new Renderer(canvas);

// ── CSS visual feedback (pan translate only) ──────────────────────────────────

let cssDx = 0;
let cssDy = 0;

function applyCSS() {
  if (cssDx === 0 && cssDy === 0) {
    canvas.style.transform = '';
    return;
  }
  canvas.style.transform = `translate(${cssDx}px,${cssDy}px)`;
}

// ── RAF loop ──────────────────────────────────────────────────────────────────

let panDirty     = false;
let zoomDirty    = false;
let previewDirty = false;

function makeRenderState() {
  return {
    world_origin_re_hi: world_origin_re[0],
    world_origin_re_lo: world_origin_re[1],
    world_origin_im_hi: world_origin_im[0],
    world_origin_im_lo: world_origin_im[1],
    zoom_factor,
    max_iter,
    canvas_w,
    canvas_h,
  };
}

function rafLoop() {
  if (zoomDirty) {
    zoomDirty    = false;
    previewDirty = false;
    panDirty     = false;
    cssDx = 0; cssDy = 0; applyCSS();
    renderer.render(makeRenderState(), panX, panY);
    updateOverlay();
  } else if (previewDirty) {
    previewDirty = false;
    renderer.previewWithTransform(panX, panY, displayScale, focusCx, focusCy);
    updateOverlay();
  } else if (panDirty || renderer.hasPendingPaints()) {
    panDirty = false;
    cssDx = 0; cssDy = 0;
    applyCSS();
    renderer.flush(panX, panY);
    updateOverlay();
  }
  requestAnimationFrame(rafLoop);
}

requestAnimationFrame(rafLoop);

// ── Resize ────────────────────────────────────────────────────────────────────

function onResize() {
  const w = window.innerWidth;
  const h = window.innerHeight;

  if (canvas_w > 1) {
    const centerWx = panX + canvas_w / 2;
    panX = Math.round(centerWx * (canvas_w / w) - w / 2);
    panY = Math.round(panY + (canvas_h - h) / 2);
  } else {
    panX = Math.round(-w / 2);
    panY = Math.round(-h / 2);
  }

  canvas.width  = w;
  canvas.height = h;
  canvas_w = w;
  canvas_h = h;
  zoomDirty = true;
}

window.addEventListener('resize', onResize);
onResize();

// ── URL state ─────────────────────────────────────────────────────────────────

let _urlThrottleTimer = null;
function updateURL() {
  if (_urlThrottleTimer !== null) return;
  _urlThrottleTimer = setTimeout(() => {
    _urlThrottleTimer = null;
    const ps = pixelSize();
    const center_re = world_origin_re[0] + world_origin_re[1] + (panX + canvas_w / 2) * ps;
    const center_im = world_origin_im[0] + world_origin_im[1] - (panY + canvas_h / 2) * ps;
    const params = new URLSearchParams();
    params.set('re',   center_re.toPrecision(16));
    params.set('im',   center_im.toPrecision(16));
    params.set('zoom', zoom_factor.toPrecision(16));
    history.replaceState(null, '', '?' + params.toString());
  }, 500);
}

function loadFromURL() {
  const p    = new URLSearchParams(window.location.search);
  const re   = parseFloat(p.get('re'));
  const im   = parseFloat(p.get('im'));
  const zoom = parseFloat(p.get('zoom'));

  let changed = false;
  if (isFinite(zoom) && zoom > 0) { zoom_factor = zoom; changed = true; }
  const ps = pixelSize();
  if (isFinite(re)) {
    world_origin_re = [re - (panX + canvas_w / 2) * ps, 0.0];
    changed = true;
  }
  if (isFinite(im)) {
    world_origin_im = [im + (panY + canvas_h / 2) * ps, 0.0];
    changed = true;
  }
  if (changed) {
    max_iter  = maxIter();
    zoomDirty = true;
  }
}

loadFromURL();  // after onResize() has set canvas_w/h and panX/panY

// ── Pan + rectangle selection ─────────────────────────────────────────────────

let pointers      = new Map();
let lastPinchDist = null;

// Rectangle-selection state (shift+drag)
const selEl  = document.getElementById('sel-rect');
let selStart = null;   // { x, y, pointerId } while dragging a selection

function updateSelRect(x1, y1, x2, y2) {
  selEl.style.left   = Math.min(x1, x2) + 'px';
  selEl.style.top    = Math.min(y1, y2) + 'px';
  selEl.style.width  = Math.abs(x2 - x1) + 'px';
  selEl.style.height = Math.abs(y2 - y1) + 'px';
}

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  if (e.shiftKey) {
    selStart = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    updateSelRect(e.clientX, e.clientY, e.clientX, e.clientY);
    selEl.style.display = 'block';
  } else {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (selStart && e.pointerId === selStart.pointerId) {
    updateSelRect(selStart.x, selStart.y, e.clientX, e.clientY);
    return;
  }
  if (!pointers.has(e.pointerId)) return;

  const prev = pointers.get(e.pointerId);
  const dx = e.clientX - prev.x;
  const dy = e.clientY - prev.y;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2) {
    const pts = [...pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    if (lastPinchDist !== null && dist > 0) {
      applyZoomState(dist / lastPinchDist, canvas_w / 2, canvas_h / 2);
      displayScale = zoom_factor / renderEpochZoom;
      focusCx      = canvas_w / 2;
      focusCy      = canvas_h / 2;
      previewDirty = true;
      scheduleZoomCommit();
    }
    lastPinchDist = dist;

  } else if (pointers.size === 1) {
    lastPinchDist = null;

    panX -= dx;
    panY -= dy;

    // Immediate CSS translate feedback (compositor thread)
    cssDx += dx;
    cssDy += dy;
    applyCSS();

    panDirty = true;
  }
});

canvas.addEventListener('pointerup', (e) => {
  if (selStart && e.pointerId === selStart.pointerId) {
    selEl.style.display = 'none';
    const rectW = Math.abs(e.clientX - selStart.x);
    const rectH = Math.abs(e.clientY - selStart.y);
    if (rectW > 10 && rectH > 10) {
      zoomToRect(selStart.x, selStart.y, e.clientX, e.clientY);
    }
    selStart = null;
    return;
  }
  pointers.delete(e.pointerId);
  if (pointers.size < 2) lastPinchDist = null;
});

canvas.addEventListener('pointercancel', (e) => {
  if (selStart && e.pointerId === selStart.pointerId) {
    selEl.style.display = 'none';
    selStart = null;
    return;
  }
  pointers.delete(e.pointerId);
});

// ── Zoom state update (pure math — no CSS, no rendering) ─────────────────────

function applyZoomState(factor, cx, cy) {
  const ps_old = pixelSize();
  zoom_factor  = Math.max(zoom_factor * factor, 0.5);
  const ps_new = pixelSize();

  // World-pixel under the zoom focus point
  const wx = cx + panX;
  const wy = cy + panY;

  // Shift world_origin so the complex point at (wx, wy) stays fixed.
  const dps = ps_old - ps_new;
  world_origin_re = dd_add(world_origin_re, [ wx * dps, 0.0]);
  world_origin_im = dd_add(world_origin_im, [-wy * dps, 0.0]);
}

// ── Wheel zoom — debounced commit ─────────────────────────────────────────────

let zoomTimer = null;
const ZOOM_DEBOUNCE_MS = 100;

function commitZoom() {
  zoomTimer = null;
  // Snapshot canvas while it still shows the scaled preview; render() will
  // use this as a backdrop while new-epoch tiles stream in.
  renderer.startZoomPreview(1, 0, 0);
  renderEpochZoom = zoom_factor;
  displayScale    = 1;
  max_iter        = maxIter();
  zoomDirty       = true;
}

function scheduleZoomCommit() {
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(commitZoom, ZOOM_DEBOUNCE_MS);
}

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  applyZoomState(Math.pow(1.003, -e.deltaY), e.clientX, e.clientY);
  displayScale = zoom_factor / renderEpochZoom;
  focusCx      = e.clientX;
  focusCy      = e.clientY;
  previewDirty = true;
  scheduleZoomCommit();
}, { passive: false });

// ── Discrete zoom — immediate commit ─────────────────────────────────────────

function zoomAt(factor, cx, cy) {
  clearTimeout(zoomTimer);
  zoomTimer = null;
  // Snapshot BEFORE applyZoomState: canvas shows current (pre-zoom) state.
  // render() will draw this snapshot scaled by factor around (cx,cy) as a
  // backdrop while new tiles compute.
  renderer.startZoomPreview(factor, cx, cy);
  applyZoomState(factor, cx, cy);
  renderEpochZoom = zoom_factor;
  displayScale    = 1;
  max_iter        = maxIter();
  zoomDirty       = true;
}

// Zoom so that the rectangle (x1,y1)→(x2,y2) fills the canvas.
function zoomToRect(x1, y1, x2, y2) {
  const rectW  = Math.abs(x2 - x1);
  const rectH  = Math.abs(y2 - y1);
  const cx     = (x1 + x2) / 2;
  const cy     = (y1 + y2) / 2;
  const factor = Math.min(canvas_w / rectW, canvas_h / rectH);

  clearTimeout(zoomTimer);
  zoomTimer = null;
  // Backdrop: snapshot current canvas, draw it so the selection center (cx,cy)
  // maps to canvas center (where the selection will end up after the pan).
  renderer.startZoomPreview(factor, cx, cy, canvas_w / 2, canvas_h / 2);
  applyZoomState(factor, cx, cy);
  panX += Math.round(cx - canvas_w / 2);
  panY += Math.round(cy - canvas_h / 2);
  renderEpochZoom = zoom_factor;
  displayScale    = 1;
  max_iter        = maxIter();
  zoomDirty       = true;
}

canvas.addEventListener('dblclick', (e) => {
  zoomAt(4, e.clientX, e.clientY);
});

document.getElementById('btn-zoom-in').addEventListener('click', () => {
  zoomAt(2, canvas_w / 2, canvas_h / 2);
});
document.getElementById('btn-zoom-out').addEventListener('click', () => {
  zoomAt(0.5, canvas_w / 2, canvas_h / 2);
});

// ── Overlay ───────────────────────────────────────────────────────────────────

const elRe   = document.getElementById('info-re');
const elIm   = document.getElementById('info-im');
const elZoom = document.getElementById('info-zoom');

function formatCoord(val) {
  const digits = Math.max(6, Math.ceil(Math.log10(zoom_factor)) + 3);
  if (Math.abs(val) < 1e-4 || Math.abs(val) > 1e6) {
    return val.toExponential(Math.min(digits, 16));
  }
  return val.toPrecision(Math.min(digits, 16));
}

function updateOverlay() {
  const ps = pixelSize();
  const center_re = world_origin_re[0] + world_origin_re[1] + (panX + canvas_w / 2) * ps;
  const center_im = world_origin_im[0] + world_origin_im[1] - (panY + canvas_h / 2) * ps;

  elRe.textContent   = formatCoord(center_re);
  elIm.textContent   = formatCoord(center_im);
  const exp = Math.log10(zoom_factor);
  elZoom.textContent = exp >= 2
    ? '10^' + exp.toFixed(2)
    : zoom_factor.toFixed(3) + '×';

  updateURL();
}

updateOverlay();
