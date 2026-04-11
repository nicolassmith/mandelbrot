// Application state, navigation, and UI wiring.
//
// Zoom design:
//  - No CSS transforms for zoom. On every zoom commit the canvas is repainted
//    directly from the world-space tile cache (same mechanism as pan).
//  - Wheel zoom: applyZoomState() updates logical state each event; canvas is
//    scaled via ctx.setTransform() each RAF frame; tile recomputation is
//    debounced 100 ms after scrolling stops.
//  - Discrete zoom (buttons, dblclick): 300 ms cubic ease-out animation via
//    ctx.setTransform(), then render() commits new tiles at the correct level.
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

// ── Zoom visual state ─────────────────────────────────────────────────────────
// displayScale = zoom_factor / renderEpochZoom: visual ratio since last render.
// Drives ctx.setTransform() during scroll debounce and discrete animations.

let renderEpochZoom = 1.0;  // zoom at which current epoch's tiles were computed
let displayScale    = 1.0;  // visual multiplier for ctx.setTransform()
let focusCx         = 0;    // last zoom focus (screen x)
let focusCy         = 0;    // last zoom focus (screen y)
let zoomAnim        = null; // { t0, duration, factor, cx, cy } for discrete zoom

// ── RAF loop ──────────────────────────────────────────────────────────────────

let panDirty     = false;
let zoomDirty    = false;  // full render: new epoch + repaint from cache
let previewDirty = false;  // fast preview: repaint from cache with transform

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
  // Priority 1: drive discrete zoom animation (cubic ease-out)
  if (zoomAnim) {
    const t        = Math.min((timestamp - zoomAnim.t0) / zoomAnim.duration, 1);
    const eased    = 1 - Math.pow(1 - t, 3);
    const curScale = zoomAnim.startScale + (zoomAnim.endScale - zoomAnim.startScale) * eased;

    if (t >= 1) {
      // Animation complete — commit the logical zoom, then render with the
      // final scale passed explicitly so the initial cache repaint is visually
      // identical to the last animation frame (no implicit _displayScale state).
      const finalScale = zoomAnim.endScale;
      const finalCx    = zoomAnim.cx;
      const finalCy    = zoomAnim.cy;
      applyZoomState(finalScale, finalCx, finalCy);
      renderEpochZoom = zoom_factor;
      displayScale    = 1;
      max_iter        = maxIter();
      zoomAnim        = null;
      zoomDirty       = false;
      previewDirty    = false;
      panDirty        = false;
      cssDx = 0; cssDy = 0; applyCSS();
      renderer.render(makeRenderState(), panX, panY, finalScale, finalCx, finalCy);
      updateOverlay();
    } else {
      renderer.previewWithTransform(panX, panY, curScale, zoomAnim.cx, zoomAnim.cy);
      updateOverlay();
    }
  }

  // Priority 2: commit a full zoom render (new epoch, new tiles, repaint cache)
  // Fired by resize, URL load, wheel-zoom debounce — not by animation end.
  if (zoomDirty && !zoomAnim) {
    zoomDirty    = false;
    previewDirty = false;
    panDirty     = false;
    cssDx = 0; cssDy = 0; applyCSS();
    renderer.render(makeRenderState(), panX, panY);
    updateOverlay();

  // Priority 3: wheel scroll preview via canvas transform
  } else if (previewDirty && !zoomAnim) {
    previewDirty = false;
    renderer.previewWithTransform(panX, panY, displayScale, focusCx, focusCy);
    updateOverlay();

  // Priority 4: pan move or new tile arrivals (only when no zoom activity)
  } else if (!zoomAnim && (panDirty || renderer.hasPendingPaints())) {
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
    max_iter = maxIter();
    renderEpochZoom = zoom_factor;
    zoomDirty = true;
  }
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

// ── Wheel zoom (canvas transform preview; tile recompute debounced 100 ms) ────

let zoomTimer = null;
const ZOOM_DEBOUNCE_MS = 100;

function applyZoomWheel(factor, cx, cy) {
  // Cancel any running discrete animation — wheel takes over immediately.
  if (zoomAnim) {
    zoomAnim = null;
    renderEpochZoom = zoom_factor;
    displayScale = 1;
  }
  applyZoomState(factor, cx, cy);
  // Compute displayScale from actual zoom_factor to correctly handle clamping.
  displayScale = zoom_factor / renderEpochZoom;
  focusCx = cx;
  focusCy = cy;
  previewDirty = true;
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(commitZoom, ZOOM_DEBOUNCE_MS);
}

function commitZoom() {
  zoomTimer       = null;
  renderEpochZoom = zoom_factor;
  displayScale    = 1;
  max_iter        = maxIter();
  zoomDirty       = true;
}

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  applyZoomWheel(Math.pow(1.003, -e.deltaY), e.clientX, e.clientY);
}, { passive: false });

// ── Discrete zoom (300 ms animation via canvas transform) ─────────────────────

function applyZoomDiscrete(factor, cx, cy) {
  clearTimeout(zoomTimer);
  zoomTimer = null;

  let startScale = 1;
  if (zoomAnim) {
    // Compute where the current animation is right now and chain from that visual
    // position. This prevents the snap-to-1 that occurs when a new animation always
    // starts its curScale at 1 regardless of where the old one was.
    const t = Math.min((performance.now() - zoomAnim.t0) / zoomAnim.duration, 1);
    const eased = 1 - Math.pow(1 - t, 3);
    startScale = zoomAnim.startScale + (zoomAnim.endScale - zoomAnim.startScale) * eased;
    // Keep renderEpochZoom at its original value — tiles stay valid relative to it.
  } else {
    // Fresh animation — sync renderEpochZoom to current logical zoom.
    renderEpochZoom = zoom_factor;
    displayScale    = 1;
  }

  focusCx = cx;
  focusCy = cy;
  zoomAnim = { t0: performance.now(), duration: 300, startScale, endScale: startScale * factor, cx, cy };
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
