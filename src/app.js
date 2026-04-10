// Application state, navigation, and UI wiring.
//
// Architecture:
//  - "panX/panY" track the world-pixel offset of the viewport from the tile grid.
//    Tile (tx,ty) appears on screen at (tx*TILE - panX, ty*TILE - panY).
//  - Pan updates panX/panY and applies a CSS translate for zero-cost instant feedback.
//    The RAF loop repaints the canvas at the new offset (no recomputation).
//  - renderer.render() is only called on zoom or resize (new epoch, new tile requests).
//  - Zoom applies CSS scale first (instant feedback), then calls render() for new tiles.

import { Renderer } from './renderer.js';
import { dd_add } from './precision.js';

// ── State ─────────────────────────────────────────────────────────────────────

const state = {
  center_re_hi: -0.5,
  center_re_lo:  0.0,
  center_im_hi:  0.0,
  center_im_lo:  0.0,
  zoom_factor:   1.0,
  max_iter:      100,
  canvas_w:      1,
  canvas_h:      1,
};

// World-pixel pan offset: tile (tx,ty) renders at (tx*TILE - panX, ty*TILE - panY).
let panX = 0;
let panY = 0;

function pixelSize() {
  return 4.0 / state.zoom_factor / state.canvas_w;
}

function maxIter() {
  return Math.min(Math.floor(100 + 50 * Math.log2(Math.max(state.zoom_factor, 1))), 5000);
}

// ── Renderer ──────────────────────────────────────────────────────────────────

const canvas = document.getElementById('canvas');
const renderer = new Renderer(canvas);

// ── CSS transform for instant feedback ───────────────────────────────────────

let cssDx = 0;
let cssDy = 0;
let cssScale = 1;
let cssOx = 0;
let cssOy = 0;

function applyCSS() {
  if (cssDx === 0 && cssDy === 0 && cssScale === 1) {
    canvas.style.transform = '';
    canvas.style.transformOrigin = '';
    return;
  }
  canvas.style.transformOrigin = `${cssOx}px ${cssOy}px`;
  canvas.style.transform = `translate(${cssDx}px, ${cssDy}px) scale(${cssScale})`;
}

// ── RAF loop ──────────────────────────────────────────────────────────────────

let panDirty  = false;
let zoomDirty = false;

function rafLoop() {
  if (zoomDirty) {
    zoomDirty = false;
    panDirty  = false;
    state.max_iter = maxIter();

    cssDx = 0; cssDy = 0; cssScale = 1;
    canvas.style.transform = '';
    canvas.style.transformOrigin = '';

    renderer.render({ ...state }, panX, panY);
    updateOverlay();

  } else if (panDirty || renderer.hasPendingPaints()) {
    panDirty = false;

    cssDx = 0; cssDy = 0;
    canvas.style.transform = '';
    canvas.style.transformOrigin = '';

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

  if (state.canvas_w > 1) {
    // Keep complex center fixed: adjust pan so center screen pixel stays at same world-pixel.
    // panX_new + w_new/2 = panX_old + w_old/2  →  panX_new = panX_old - (w_new - w_old)/2
    panX -= (w - state.canvas_w) / 2;
    panY -= (h - state.canvas_h) / 2;
  } else {
    // First call: place viewport so screen center = world-pixel (0,0).
    // With panX = -w/2: tile (tx,ty) screen x = tx*TILE - panX = tx*TILE + w/2.
    // Tile 0 starts at screen center; tiles tile toward both edges symmetrically.
    panX = -w / 2;
    panY = -h / 2;
  }

  canvas.width  = w;
  canvas.height = h;
  state.canvas_w = w;
  state.canvas_h = h;
  zoomDirty = true;
}

window.addEventListener('resize', onResize);
onResize();

// ── Pan ───────────────────────────────────────────────────────────────────────

let pointers = new Map();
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
      applyZoom(dist / lastPinchDist, state.canvas_w / 2, state.canvas_h / 2);
    }
    lastPinchDist = dist;

  } else if (pointers.size === 1) {
    lastPinchDist = null;

    // Pan: shift world-pixel offset (dragging right = moving viewport left = panX decreases)
    panX -= dx;
    panY -= dy;

    // Immediate CSS feedback
    cssDx += dx;
    cssDy += dy;
    cssOx = state.canvas_w / 2;
    cssOy = state.canvas_h / 2;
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

// ── Zoom ──────────────────────────────────────────────────────────────────────

function applyZoom(factor, cx, cy) {
  // Pixel size before and after
  const ps_before = pixelSize();

  state.zoom_factor = Math.max(state.zoom_factor * factor, 0.5);

  const ps_after = pixelSize();

  // Keep the complex point under screen (cx, cy) fixed.
  // That pixel is at offset (cx - canvas_w/2) from center in screen space,
  // so delta_re = (cx - canvas_w/2) * (ps_before - ps_after)
  const dcx =  cx - state.canvas_w / 2;
  const dcy =  cy - state.canvas_h / 2;
  const new_re = dd_add([state.center_re_hi, state.center_re_lo],
    [ dcx * (ps_before - ps_after), 0.0]);
  const new_im = dd_add([state.center_im_hi, state.center_im_lo],
    [-dcy * (ps_before - ps_after), 0.0]);
  state.center_re_hi = new_re[0]; state.center_re_lo = new_re[1];
  state.center_im_hi = new_im[0]; state.center_im_lo = new_im[1];

  // CSS scale for instant feedback
  cssScale *= factor;
  cssOx = cx;
  cssOy = cy;
  applyCSS();

  zoomDirty = true;
}

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  applyZoom(Math.pow(1.003, -e.deltaY), e.clientX, e.clientY);
}, { passive: false });

canvas.addEventListener('dblclick', (e) => {
  applyZoom(4, e.clientX, e.clientY);
});

document.getElementById('btn-zoom-in').addEventListener('click', () => {
  applyZoom(2, state.canvas_w / 2, state.canvas_h / 2);
});
document.getElementById('btn-zoom-out').addEventListener('click', () => {
  applyZoom(0.5, state.canvas_w / 2, state.canvas_h / 2);
});

// ── Overlay ───────────────────────────────────────────────────────────────────

const elRe   = document.getElementById('info-re');
const elIm   = document.getElementById('info-im');
const elZoom = document.getElementById('info-zoom');

function formatCoord(hi, lo) {
  const digits = Math.max(6, Math.ceil(Math.log10(state.zoom_factor)) + 3);
  const val = hi + lo;
  if (Math.abs(val) < 1e-4 || Math.abs(val) > 1e6) {
    return val.toExponential(Math.min(digits, 16));
  }
  return val.toPrecision(Math.min(digits, 16));
}

function updateOverlay() {
  elRe.textContent   = formatCoord(state.center_re_hi, state.center_re_lo);
  elIm.textContent   = formatCoord(state.center_im_hi, state.center_im_lo);
  const exp = Math.log10(state.zoom_factor);
  elZoom.textContent = exp >= 2
    ? '10^' + exp.toFixed(2)
    : state.zoom_factor.toFixed(3) + '×';
}

updateOverlay();
