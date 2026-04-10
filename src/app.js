// Application state, navigation, and UI wiring.
//
// Coordinate architecture:
//  - world_origin_re/im: complex coordinate at world-pixel (0, 0). Changes only
//    on zoom or resize. Pan-independent — tiles computed from this are stable.
//  - panX/panY (integer): world-pixel coords of the viewport top-left corner.
//    Screen pixel (sx, sy) = world-pixel (sx + panX, sy + panY).
//    Tile (tx,ty) paints at screen (tx*TILE - panX, ty*TILE - panY).
//  - Complex at world-pixel (wx,wy):  re = world_origin_re + wx * pixel_size
//                                     im = world_origin_im - wy * pixel_size
//  - Displayed center (screen center = world-pixel (panX+cw/2, panY+ch/2)):
//    center_re = world_origin_re + (panX + cw/2) * pixel_size
//
// Pan: only updates panX/panY. No recomputation. Instant CSS translate feedback.
// Zoom: updates world_origin (DD) + epoch++. CSS scale feedback first.

import { Renderer } from './renderer.js';
import { dd_add, dd_sub, dd_scale } from './precision.js';

// ── State ─────────────────────────────────────────────────────────────────────

// Complex coordinate at world-pixel (0, 0). DD precision for deep zoom.
// Changes only on zoom or resize.
let world_origin_re = [-0.5, 0.0];
let world_origin_im = [ 0.0, 0.0];

let zoom_factor = 1.0;
let max_iter = 100;
let canvas_w = 1;
let canvas_h = 1;

// Viewport position: integer world-pixel coords of the top-left corner of screen.
// panX/panY are always integers to keep drawImage calls pixel-sharp.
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

// ── CSS transform for instant feedback ───────────────────────────────────────
// Pan: CSS translate gives zero-latency visual response before RAF repaints.
// Zoom: CSS scale before new tiles are ready.

let cssDx = 0;    // accumulated CSS translate since last RAF repaint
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

let panDirty  = false;   // pan changed — flush canvas at new panX/panY
let zoomDirty = false;   // zoom/resize — full render() needed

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
    zoomDirty = false;
    panDirty  = false;
    max_iter = maxIter();

    cssScale = 1; cssDx = 0; cssDy = 0;
    canvas.style.transform = '';
    canvas.style.transformOrigin = '';

    renderer.render(makeRenderState(), panX, panY);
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

  if (canvas_w > 1) {
    // Keep displayed center at the same complex point.
    // Screen center was at world-pixel (panX + canvas_w/2, panY + canvas_h/2).
    // pixel_size changes because canvas_w changes: ps_new = 4/zoom/w.
    // Keep (panX_new + w/2) * ps_new = (panX + canvas_w/2) * ps_old
    // => panX_new = (panX + canvas_w/2) * (canvas_w/w) - w/2
    // For Y: pixel_size doesn't change with height (only canvas_w matters),
    // so keep world-pixel Y of center constant:
    // panY_new + h/2 = panY + canvas_h/2  =>  panY_new = panY + (canvas_h - h)/2
    const centerWx = panX + canvas_w / 2;
    panX = Math.round(centerWx * (canvas_w / w) - w / 2);
    panY = Math.round(panY + (canvas_h - h) / 2);
  } else {
    // First call: place viewport so screen center = world-pixel (0, 0)
    // world_origin is the complex at world-pixel (0,0) = (-0.5, 0i)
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
      applyZoom(dist / lastPinchDist, canvas_w / 2, canvas_h / 2);
    }
    lastPinchDist = dist;

  } else if (pointers.size === 1) {
    lastPinchDist = null;

    // Pan: shift viewport in world-pixel space (integer deltas)
    panX -= dx;
    panY -= dy;

    // Immediate CSS translate feedback (compositor thread — zero JS paint cost)
    cssDx += dx;
    cssDy += dy;
    cssOx = canvas_w / 2;
    cssOy = canvas_h / 2;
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
  const ps_old = pixelSize();
  zoom_factor = Math.max(zoom_factor * factor, 0.5);
  const ps_new = pixelSize();

  // World-pixel coordinates of the zoom focus point.
  // Screen pixel (cx, cy) = world-pixel (cx + panX, cy + panY).
  const wx = cx + panX;
  const wy = cy + panY;

  // Keep the complex point at (wx, wy) fixed as we change pixel size.
  // c_re = world_origin_re + wx * ps_old  (before zoom)
  // c_re = world_origin_re_new + wx * ps_new  (after zoom, same c_re)
  // => world_origin_re_new = world_origin_re + wx * (ps_old - ps_new)
  const dps = ps_old - ps_new;
  world_origin_re = dd_add(world_origin_re, [wx * dps, 0.0]);
  world_origin_im = dd_add(world_origin_im, [-wy * dps, 0.0]);

  // CSS scale for instant visual feedback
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
  applyZoom(2, canvas_w / 2, canvas_h / 2);
});
document.getElementById('btn-zoom-out').addEventListener('click', () => {
  applyZoom(0.5, canvas_w / 2, canvas_h / 2);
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
  // Displayed center = complex at screen center = world-pixel (panX+cw/2, panY+ch/2)
  const ps = pixelSize();
  const center_re = world_origin_re[0] + world_origin_re[1]
    + (panX + canvas_w / 2) * ps;
  const center_im = world_origin_im[0] + world_origin_im[1]
    - (panY + canvas_h / 2) * ps;

  elRe.textContent   = formatCoord(center_re);
  elIm.textContent   = formatCoord(center_im);
  const exp = Math.log10(zoom_factor);
  elZoom.textContent = exp >= 2
    ? '10^' + exp.toFixed(2)
    : zoom_factor.toFixed(3) + '×';
}

updateOverlay();
