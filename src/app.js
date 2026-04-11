// Application state, navigation, and UI wiring.
//
// Zoom design:
//  - No CSS transforms for zoom. On every zoom event the canvas is repainted
//    directly from the world-space tile cache (same mechanism as pan), so
//    cached tiles fill the full viewport with no black borders.
//  - Wheel zoom: state updates each event, canvas preview refreshed each RAF
//    frame, tile recomputation debounced 100 ms after scroll stops.
//  - Discrete zoom (buttons, dblclick): immediate render() which repaints
//    from cache then starts computing new tiles.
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

// Integer world-pixel offset of viewport top-left.
// Screen pixel (sx,sy) = world-pixel (sx+panX, sy+panY).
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

// ── CSS visual feedback (pan translate only — zoom does not use CSS) ──────────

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
let zoomDirty    = false;  // full render: new epoch + repaint from cache
let previewDirty = false;  // fast preview: repaint from cache, no epoch change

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
  // Priority 1: commit a full zoom render (new epoch, new tiles, repaint cache)
  if (zoomDirty) {
    zoomDirty    = false;
    previewDirty = false;
    panDirty     = false;
    max_iter     = maxIter();
    renderer.render(makeRenderState(), panX, panY);
    updateOverlay();

  // Priority 2: fast cache preview during wheel scroll debounce
  } else if (previewDirty) {
    previewDirty = false;
    renderer.previewAt(panX, panY);
    updateOverlay();

  // Priority 3: pan move or new tile arrivals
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

function updateURL() {
  const ps = pixelSize();
  const center_re = world_origin_re[0] + world_origin_re[1] + (panX + canvas_w / 2) * ps;
  const center_im = world_origin_im[0] + world_origin_im[1] - (panY + canvas_h / 2) * ps;
  const params = new URLSearchParams();
  params.set('re',   center_re.toPrecision(16));
  params.set('im',   center_im.toPrecision(16));
  params.set('zoom', zoom_factor.toPrecision(16));
  history.replaceState(null, '', '?' + params.toString());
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
  if (changed) { max_iter = maxIter(); zoomDirty = true; }
}

loadFromURL();  // after onResize() has set canvas_w/h and panX/panY

// ── Pan ───────────────────────────────────────────────────────────────────────

let pointers      = new Map();
let lastPinchDist = null;

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
});

canvas.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;

  const prev = pointers.get(e.pointerId);
  const dx = e.clientX - prev.x;
  const dy = e.clientY - prev.y;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2) {
    const pts = [...pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    if (lastPinchDist !== null && dist > 0) {
      applyZoomWheel(dist / lastPinchDist, canvas_w / 2, canvas_h / 2);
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

canvas.addEventListener('pointerup',     (e) => {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) lastPinchDist = null;
});
canvas.addEventListener('pointercancel', (e) => {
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

// ── Wheel zoom (preview each RAF frame; tile recompute debounced 100 ms) ──────

let zoomTimer = null;
const ZOOM_DEBOUNCE_MS = 100;

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  applyZoomState(Math.pow(1.003, -e.deltaY), e.clientX, e.clientY);
  previewDirty = true;
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => { zoomTimer = null; zoomDirty = true; }, ZOOM_DEBOUNCE_MS);
}, { passive: false });

// ── Discrete zoom (immediate render: cache repaint + new tiles) ───────────────

function applyZoomDiscrete(factor, cx, cy) {
  clearTimeout(zoomTimer);
  zoomTimer = null;
  applyZoomState(factor, cx, cy);
  zoomDirty = true;
}

canvas.addEventListener('dblclick', (e) => {
  applyZoomDiscrete(4, e.clientX, e.clientY);
});

document.getElementById('btn-zoom-in').addEventListener('click', () => {
  applyZoomDiscrete(2, canvas_w / 2, canvas_h / 2);
});
document.getElementById('btn-zoom-out').addEventListener('click', () => {
  applyZoomDiscrete(0.5, canvas_w / 2, canvas_h / 2);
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
