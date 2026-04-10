// Application state, navigation, and UI wiring.
//
// Smoothness design:
//  - Event handlers update state and set visualDx/Dy/Scale for CSS transform feedback.
//    They NEVER call renderer.render() directly.
//  - A single RAF loop owns all rendering. It resets the CSS transform, calls
//    renderer.render() (on state change) or renderer.flushPendingTiles() (on tile arrival),
//    and updates the DOM overlay — all synchronized to the display refresh cycle.
//  - CSS transform on the canvas gives instant, zero-cost visual feedback before the
//    RAF fires, so pan and zoom feel immediate even if computation is ongoing.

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

function pixelSize() {
  return 4.0 / state.zoom_factor / state.canvas_w;
}

function maxIter() {
  return Math.min(Math.floor(100 + 50 * Math.log2(Math.max(state.zoom_factor, 1))), 5000);
}

// ── Renderer ──────────────────────────────────────────────────────────────────

const canvas = document.getElementById('canvas');
const renderer = new Renderer(canvas);

// ── Visual offset (CSS transform — compositor thread, zero JS paint cost) ─────

let visualDx    = 0;  // accumulated pan offset since last RAF
let visualDy    = 0;
let visualScale = 1;  // accumulated zoom scale since last RAF
let visualOx    = 0;  // zoom origin x
let visualOy    = 0;  // zoom origin y

function applyVisualTransform() {
  // Combine pan and scale into a single CSS transform.
  // Order: translate first (shifts origin), then scale around (visualOx, visualOy).
  if (visualDx === 0 && visualDy === 0 && visualScale === 1) {
    canvas.style.transform = '';
    canvas.style.transformOrigin = '';
    return;
  }
  canvas.style.transformOrigin = `${visualOx}px ${visualOy}px`;
  canvas.style.transform =
    `translate(${visualDx}px, ${visualDy}px) scale(${visualScale})`;
}

// ── RAF render loop ───────────────────────────────────────────────────────────

let stateDirty = true; // start dirty so first frame renders

function markDirty() { stateDirty = true; }

function rafLoop() {
  const needsRender = stateDirty || renderer.hasPendingTiles();

  if (needsRender) {
    if (stateDirty) {
      stateDirty = false;
      state.max_iter = maxIter();

      // 1. Bake the CSS visual offset into actual canvas pixels so the canvas
      //    always shows something while new tiles compute. This is equivalent
      //    to what the CSS transform was already showing the user.
      renderer.bakeTransform(visualDx, visualDy, visualScale, visualOx, visualOy);

      // 2. Reset CSS transform — canvas is now drawn at correct coords.
      visualDx = 0; visualDy = 0; visualScale = 1;
      canvas.style.transform = '';
      canvas.style.transformOrigin = '';

      // 3. Queue new tiles; they stream on top of the baked framebuffer.
      renderer.render({ ...state });
      updateOverlay();
    } else {
      renderer.flushPendingTiles();
    }
  }

  requestAnimationFrame(rafLoop);
}

requestAnimationFrame(rafLoop);

// ── Resize ────────────────────────────────────────────────────────────────────

function onResize() {
  canvas.width  = window.innerWidth;
  canvas.height = window.innerHeight;
  state.canvas_w = canvas.width;
  state.canvas_h = canvas.height;
  markDirty();
}

window.addEventListener('resize', onResize);
onResize();

// ── Pan ───────────────────────────────────────────────────────────────────────

let pointers = new Map();      // pointerId → {x, y}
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
    if (lastPinchDist !== null && dist > 0) {
      const ratio = dist / lastPinchDist;
      applyZoom(ratio, state.canvas_w / 2, state.canvas_h / 2);
    }
    lastPinchDist = dist;

  } else if (pointers.size === 1) {
    lastPinchDist = null;

    // 1. Immediate CSS visual feedback (compositor thread — zero cost).
    visualDx += dx;
    visualDy += dy;
    visualOx = state.canvas_w / 2;
    visualOy = state.canvas_h / 2;
    applyVisualTransform();

    // 2. Update complex state (picked up by RAF).
    const ps = pixelSize();
    const new_re = dd_add([state.center_re_hi, state.center_re_lo], [(-dx) * ps, 0.0]);
    const new_im = dd_add([state.center_im_hi, state.center_im_lo], [  dy  * ps, 0.0]);
    state.center_re_hi = new_re[0]; state.center_re_lo = new_re[1];
    state.center_im_hi = new_im[0]; state.center_im_lo = new_im[1];

    markDirty();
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
  const ps_before = pixelSize();
  state.zoom_factor = Math.max(state.zoom_factor * factor, 0.5);
  const ps_after = pixelSize();

  // Shift center so the complex point under (cx, cy) stays fixed.
  const dcx = cx - state.canvas_w / 2;
  const dcy = cy - state.canvas_h / 2;
  const delta_re = dcx * (ps_before - ps_after);
  const delta_im = dcy * (ps_before - ps_after);
  const new_re = dd_add([state.center_re_hi, state.center_re_lo], [delta_re,  0.0]);
  const new_im = dd_add([state.center_im_hi, state.center_im_lo], [-delta_im, 0.0]);
  state.center_re_hi = new_re[0]; state.center_re_lo = new_re[1];
  state.center_im_hi = new_im[0]; state.center_im_lo = new_im[1];

  // Immediate CSS visual feedback.
  visualScale *= factor;
  visualOx = cx;
  visualOy = cy;
  applyVisualTransform();

  markDirty();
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

// ── Overlay — updated only in RAF loop, not on every input event ──────────────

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
