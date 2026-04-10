// Application state, navigation, and UI wiring.
// Center is stored as double-double [hi, lo] for deep-zoom correctness.

import { Renderer } from './renderer.js';
import { dd_add } from './precision.js';

// ── State ─────────────────────────────────────────────────────────────────────

const state = {
  center_re_hi: -0.5,   // double-double center real
  center_re_lo:  0.0,
  center_im_hi:  0.0,   // double-double center imaginary
  center_im_lo:  0.0,
  zoom_factor:   1.0,   // 1 = full set visible (~4 units wide)
  max_iter:      100,
  canvas_w:      1,
  canvas_h:      1,
};

function pixelSize() {
  return 4.0 / state.zoom_factor / state.canvas_w;
}

function maxIter() {
  return Math.min(Math.floor(100 + 50 * Math.log2(Math.max(state.zoom_factor, 1))), 5000);
}

// ── Renderer ──────────────────────────────────────────────────────────────────

const canvas = document.getElementById('canvas');
const renderer = new Renderer(canvas);

function scheduleRender() {
  state.max_iter = maxIter();
  renderer.render({ ...state });
}

// ── Resize ────────────────────────────────────────────────────────────────────

function onResize() {
  canvas.width  = window.innerWidth;
  canvas.height = window.innerHeight;
  state.canvas_w = canvas.width;
  state.canvas_h = canvas.height;
  scheduleRender();
}

window.addEventListener('resize', onResize);
onResize();

// ── Pan ───────────────────────────────────────────────────────────────────────

let pointers = new Map(); // pointerId → {x, y}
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
    // Pinch-to-zoom
    const pts = [...pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    if (lastPinchDist !== null) {
      const ratio = dist / lastPinchDist;
      applyZoom(ratio, state.canvas_w / 2, state.canvas_h / 2);
    }
    lastPinchDist = dist;
  } else if (pointers.size === 1) {
    // Pan: subtract dx/dy in complex-plane units from center.
    // Canvas +x → complex +re, canvas +y → complex -im.
    lastPinchDist = null;
    const ps = pixelSize();
    const new_re = dd_add([state.center_re_hi, state.center_re_lo], [(-dx) * ps, 0.0]);
    const new_im = dd_add([state.center_im_hi, state.center_im_lo], [  dy  * ps, 0.0]);
    state.center_re_hi = new_re[0]; state.center_re_lo = new_re[1];
    state.center_im_hi = new_im[0]; state.center_im_lo = new_im[1];

    scheduleRender();
    updateOverlay();
  }
});

canvas.addEventListener('pointerup',     (e) => { pointers.delete(e.pointerId); if (pointers.size < 2) lastPinchDist = null; });
canvas.addEventListener('pointercancel', (e) => { pointers.delete(e.pointerId); });

// ── Zoom (wheel + buttons + double-click) ─────────────────────────────────────

function applyZoom(factor, cx, cy) {
  // Re-centre so the point under the cursor stays fixed.
  const ps_before = pixelSize();
  state.zoom_factor *= factor;
  state.zoom_factor = Math.max(state.zoom_factor, 0.5);
  const ps_after = pixelSize();

  // Shift centre so pixel (cx, cy) maps to the same complex point.
  const dcx = cx - state.canvas_w / 2;
  const dcy = cy - state.canvas_h / 2;
  // The complex coordinate under cursor was: center + (dcx * ps_before, -dcy * ps_before)
  // After zoom it maps to: center + (dcx * ps_after, -dcy * ps_after)
  // Adjust center to compensate:
  const delta_re = dcx * (ps_before - ps_after);
  const delta_im = dcy * (ps_before - ps_after); // note: im axis inverted
  const new_re = dd_add([state.center_re_hi, state.center_re_lo], [delta_re, 0.0]);
  const new_im = dd_add([state.center_im_hi, state.center_im_lo], [-delta_im, 0.0]);
  state.center_re_hi = new_re[0]; state.center_re_lo = new_re[1];
  state.center_im_hi = new_im[0]; state.center_im_lo = new_im[1];

  scheduleRender();
  updateOverlay();
}

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = Math.pow(1.003, -e.deltaY);
  applyZoom(factor, e.clientX, e.clientY);
}, { passive: false });

canvas.addEventListener('dblclick', (e) => {
  applyZoom(4, e.clientX, e.clientY);
});

document.getElementById('btn-zoom-in').addEventListener('click',  () => applyZoom(2, state.canvas_w / 2, state.canvas_h / 2));
document.getElementById('btn-zoom-out').addEventListener('click', () => applyZoom(0.5, state.canvas_w / 2, state.canvas_h / 2));

// ── Overlay ───────────────────────────────────────────────────────────────────

const elRe   = document.getElementById('info-re');
const elIm   = document.getElementById('info-im');
const elZoom = document.getElementById('info-zoom');

function formatCoord(hi, lo) {
  // Show enough significant figures based on zoom level.
  const digits = Math.max(6, Math.ceil(Math.log10(state.zoom_factor)) + 3);
  const val = hi + lo;
  // Use exponential notation when the absolute value is very small or very large.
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
