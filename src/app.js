// Application state, navigation, and UI wiring.
//
// Zoom smoothness design:
//  - Wheel zoom: CSS scale accumulates while scrolling. After 150ms of silence,
//    bakeTransform() bakes the CSS scale into canvas pixels, CSS resets, and
//    renderer.render() starts computing new tiles on top of the baked image.
//  - Discrete zoom (buttons, dblclick): animate CSS scale from current→target
//    over 250ms (cubic ease-out), then bake + render.
//  - In both cases, new tiles stream IN on top of the baked image (no full-clear
//    between zoom and tile arrival), so the image refines smoothly.
//
// Pan smoothness design (unchanged from previous version):
//  - Pan updates panX/panY (integer world-pixel offset) + CSS translate.
//  - RAF resets CSS translate, repaints canvas at new pan position from cache.
//  - New tile buffer (MARGIN=2) ensures edges stay filled during pan.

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

// ── CSS visual feedback ───────────────────────────────────────────────────────

// Pan accumulates into cssDx/cssDy. Zoom accumulates into cssScale.
// applyCSS() writes a single combined transform to the canvas element.
let cssDx    = 0;
let cssDy    = 0;
let cssScale = 1;
let cssOx    = 0;  // zoom origin
let cssOy    = 0;

function applyCSS() {
  if (cssDx === 0 && cssDy === 0 && cssScale === 1) {
    canvas.style.transform = '';
    canvas.style.transformOrigin = '';
    return;
  }
  canvas.style.transformOrigin = `${cssOx}px ${cssOy}px`;
  canvas.style.transform = `translate(${cssDx}px,${cssDy}px) scale(${cssScale})`;
}

function resetCSS() {
  cssDx = 0; cssDy = 0; cssScale = 1;
  canvas.style.transform = '';
  canvas.style.transformOrigin = '';
}

// ── Zoom animation (discrete zooms only) ─────────────────────────────────────

let zoomAnim = null;  // { t0, duration, fromScale, toScale, ox, oy }

const ZOOM_ANIM_MS = 250;

function startZoomAnim(additionalFactor, cx, cy) {
  // If an animation is already running, snap it to its target first
  if (zoomAnim) {
    cssScale = zoomAnim.toScale;
    cssOx    = zoomAnim.ox;
    cssOy    = zoomAnim.oy;
    applyCSS();
  }

  zoomAnim = {
    t0:        performance.now(),
    duration:  ZOOM_ANIM_MS,
    fromScale: cssScale,
    toScale:   cssScale * additionalFactor,
    ox:        cx,
    oy:        cy,
  };
  zoomPending = true;
}

// ── Zoom debounce (wheel zoom) ────────────────────────────────────────────────

let zoomTimer = null;
const ZOOM_DEBOUNCE_MS = 150;

function scheduleZoomRender() {
  zoomTimer = null;
  zoomDirty = true;
}

// ── RAF loop ──────────────────────────────────────────────────────────────────

let panDirty   = false;
let zoomDirty  = false;
let zoomPending = false;  // true while debounce or animation is in flight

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

function rafLoop(timestamp) {
  // 1. Drive discrete zoom animation (cubic ease-out in log-scale)
  if (zoomAnim) {
    const t = Math.min((timestamp - zoomAnim.t0) / zoomAnim.duration, 1);
    const eased = 1 - (1 - t) * (1 - t) * (1 - t);
    // Exponential interpolation keeps zoom speed perceptually constant
    cssScale = zoomAnim.fromScale * Math.pow(zoomAnim.toScale / zoomAnim.fromScale, eased);
    cssOx = zoomAnim.ox;
    cssOy = zoomAnim.oy;
    applyCSS();

    if (t >= 1) {
      cssScale = zoomAnim.toScale;
      zoomAnim = null;
      // Animation done: bake + render
      zoomDirty = true;
    }
  }

  // 2. Zoom render: bake CSS into canvas, start computing new tiles
  if (zoomDirty && !zoomAnim) {
    zoomDirty  = false;
    zoomPending = false;
    panDirty   = false;
    max_iter   = maxIter();

    // Bake accumulated CSS transform into canvas pixels so the canvas shows the
    // zoomed image. New tiles will paint on top of this baked content.
    renderer.bakeTransform(cssDx, cssDy, cssScale, cssOx, cssOy);
    resetCSS();

    renderer.render(makeRenderState(), panX, panY);
    updateOverlay();

  // 3. Pan / tile arrivals (only when no zoom is in flight)
  } else if (!zoomPending && (panDirty || renderer.hasPendingPaints())) {
    panDirty = false;

    // Reset accumulated CSS pan translate; zoom animation may still drive cssScale.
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
    // Keep displayed center at same complex point.
    // Screen center was at world-pixel (panX + canvas_w/2, panY + canvas_h/2).
    // pixel_size changes (= 4/zoom/w), keep center world-pixel mapped correctly:
    // panX_new + w/2 = (panX + canvas_w/2) * (canvas_w/w)
    const centerWx = panX + canvas_w / 2;
    panX = Math.round(centerWx * (canvas_w / w) - w / 2);
    panY = Math.round(panY + (canvas_h - h) / 2);
  } else {
    // First call: screen center = world-pixel (0,0) = complex (-0.5, 0i)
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

// ── Pan ───────────────────────────────────────────────────────────────────────

let pointers    = new Map();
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
    cssOx  = canvas_w / 2;
    cssOy  = canvas_h / 2;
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
  // world_origin_re_new = world_origin_re + wx*(ps_old - ps_new)
  const dps = ps_old - ps_new;
  world_origin_re = dd_add(world_origin_re, [ wx * dps, 0.0]);
  world_origin_im = dd_add(world_origin_im, [-wy * dps, 0.0]);
}

// ── Wheel zoom (debounced; CSS scale accumulates while scrolling) ─────────────

function applyZoomWheel(factor, cx, cy) {
  // Snap any running discrete animation before composing
  if (zoomAnim) {
    cssScale = zoomAnim.toScale;
    cssOx    = zoomAnim.ox;
    cssOy    = zoomAnim.oy;
    applyCSS();
    zoomAnim = null;
  }

  applyZoomState(factor, cx, cy);
  zoomPending = true;

  // Accumulate CSS scale for visual feedback
  cssScale *= factor;
  cssOx = cx;
  cssOy = cy;
  applyCSS();

  // Debounce: wait until the user pauses, then bake + render
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(scheduleZoomRender, ZOOM_DEBOUNCE_MS);
}

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  applyZoomWheel(Math.pow(1.003, -e.deltaY), e.clientX, e.clientY);
}, { passive: false });

// ── Discrete zoom (animated) ──────────────────────────────────────────────────

function applyZoomDiscrete(factor, cx, cy) {
  // Cancel any pending wheel debounce
  clearTimeout(zoomTimer);
  zoomTimer = null;

  applyZoomState(factor, cx, cy);
  startZoomAnim(factor, cx, cy);
  // zoomDirty will be set when the animation ends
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
}

updateOverlay();
