// Web Worker: computes Mandelbrot tiles and posts back pixel data.
// Loaded as a classic worker script (not a module) for broadest browser support;
// precision.js and colormap.js are inlined via importScripts-compatible copies below.

// ── Inline double-double (mirrors precision.js without ES module syntax) ──────

const SPLITTER = 134217729.0;

function two_sum(a, b) {
  const s = a + b;
  const v = s - a;
  return [s, (a - (s - v)) + (b - v)];
}

function two_split(a) {
  const t = SPLITTER * a;
  const hi = t - (t - a);
  return [hi, a - hi];
}

function two_product(a, b) {
  const p = a * b;
  const [ahi, alo] = two_split(a);
  const [bhi, blo] = two_split(b);
  return [p, ((ahi * bhi - p) + ahi * blo + alo * bhi) + alo * blo];
}

function dd_add(a, b) {
  const [shi, slo] = two_sum(a[0], b[0]);
  const [thi, tlo] = two_sum(a[1], b[1]);
  const c = slo + thi;
  const [vhi, vlo] = two_sum(shi, c);
  const w = tlo + vlo;
  const [rhi, rlo] = two_sum(vhi, w);
  return [rhi, rlo];
}

function dd_scale(a, s) {
  const [phi, plo] = two_product(a[0], s);
  const e = a[1] * s + plo;
  const [rhi, rlo] = two_sum(phi, e);
  return [rhi, rlo];
}

function dd_mul(a, b) {
  const [phi, plo] = two_product(a[0], b[0]);
  const e = a[0] * b[1] + a[1] * b[0] + plo;
  const [rhi, rlo] = two_sum(phi, e);
  return [rhi, rlo];
}

function dd_sub(a, b) {
  return dd_add(a, [-b[0], -b[1]]);
}

// ── Inline coloring (mirrors colormap.js) ────────────────────────────────────

const PALETTE_SIZE = 2048;
const PALETTE = (function () {
  const buf = new Uint8Array(PALETTE_SIZE * 3);
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const t = i / PALETTE_SIZE;
    buf[i * 3]     = ((Math.sin(Math.PI * (t * 6.0 + 0.0)) * 0.5 + 0.5) * 255) | 0;
    buf[i * 3 + 1] = ((Math.sin(Math.PI * (t * 6.0 + 0.6)) * 0.5 + 0.5) * 255) | 0;
    buf[i * 3 + 2] = ((Math.sin(Math.PI * (t * 6.0 + 1.2)) * 0.5 + 0.5) * 255) | 0;
  }
  return buf;
})();

function writePixel(out, offset, iter, max_iter, zr2) {
  if (iter === max_iter) {
    out[offset] = out[offset + 1] = out[offset + 2] = 0;
    out[offset + 3] = 255;
    return;
  }
  const smooth = iter - Math.log2(Math.log(zr2) * 0.5) + 4.0;
  const idx = ((smooth * 24) | 0) & (PALETTE_SIZE - 1);
  out[offset]     = PALETTE[idx * 3];
  out[offset + 1] = PALETTE[idx * 3 + 1];
  out[offset + 2] = PALETTE[idx * 3 + 2];
  out[offset + 3] = 255;
}

// ── Mandelbrot iteration ──────────────────────────────────────────────────────

// Native double iteration. Returns [iter, |z|^2_at_escape].
function iterateDouble(cr, ci, max_iter) {
  let zr = 0.0, zi = 0.0, zr2 = 0.0, zi2 = 0.0;
  for (let i = 0; i < max_iter; i++) {
    zi = 2.0 * zr * zi + ci;
    zr = zr2 - zi2 + cr;
    zr2 = zr * zr;
    zi2 = zi * zi;
    if (zr2 + zi2 > 4.0) return [i, zr2 + zi2];
  }
  return [max_iter, zr2 + zi2];
}

// Double-double iteration. Returns [iter, |z|^2_approx_at_escape].
function iterateDD(cr, ci, max_iter) {
  let zr = [0.0, 0.0], zi = [0.0, 0.0];
  for (let i = 0; i < max_iter; i++) {
    // zi_new = 2*zr*zi + ci
    const zi_new = dd_add(dd_scale(dd_mul(zr, zi), 2.0), ci);
    // zr_new = zr^2 - zi^2 + cr
    const zr_new = dd_add(dd_sub(dd_mul(zr, zr), dd_mul(zi, zi)), cr);
    zr = zr_new;
    zi = zi_new;
    const zr2 = zr[0] * zr[0];
    const zi2 = zi[0] * zi[0];
    if (zr2 + zi2 > 4.0) return [i, zr2 + zi2];
  }
  return [max_iter, zr[0] * zr[0] + zi[0] * zi[0]];
}

// ── Tile computation ──────────────────────────────────────────────────────────

// computeTile is the single dispatch point for precision modes.
// Future: add 'perturbation' mode here without touching anything else.
function computeTile(msg) {
  const {
    tx, ty, epoch, pass,
    center_re_hi, center_re_lo,
    center_im_hi, center_im_lo,
    zoom_factor, max_iter,
    canvas_w, canvas_h,
    panX, panY,
  } = msg;

  const TILE = 256;
  const useDD = zoom_factor >= 1e13;

  // pixel size in complex-plane units
  const pixel_size = 4.0 / zoom_factor / canvas_w;

  // Tile (tx,ty) top-left is at world-pixel (tx*TILE, ty*TILE).
  // The center complex point is at world-pixel (panX + canvas_w/2, panY + canvas_h/2).
  // So: tile_origin_re = center_re + (tx*TILE - panX - canvas_w/2) * pixel_size
  //     tile_origin_im = center_im - (ty*TILE - panY - canvas_h/2) * pixel_size
  const dxPx = tx * TILE - panX - canvas_w / 2;
  const dyPx = ty * TILE - panY - canvas_h / 2;

  const tile_origin_re_f = center_re_hi + dxPx * pixel_size;
  const tile_origin_im_f = center_im_hi - dyPx * pixel_size;

  // double-double tile origin (only materialised when useDD)
  let tile_origin_re_dd, tile_origin_im_dd;
  if (useDD) {
    const center_re = [center_re_hi, center_re_lo];
    const center_im = [center_im_hi, center_im_lo];
    tile_origin_re_dd = dd_add(center_re, [ dxPx * pixel_size, 0.0]);
    tile_origin_im_dd = dd_add(center_im, [-dyPx * pixel_size, 0.0]);
  }

  // pass controls the stride: pass 1 → step 8, pass 2 → step 2, pass 3 → step 1
  const step = pass === 1 ? 8 : pass === 2 ? 2 : 1;
  const pixels = new Uint8ClampedArray(TILE * TILE * 4);

  for (let py = 0; py < TILE; py += step) {
    for (let px = 0; px < TILE; px += step) {
      let iter, zr2;

      if (useDD) {
        const cr = dd_add(tile_origin_re_dd, [px * pixel_size, 0.0]);
        const ci = dd_add(tile_origin_im_dd, [-py * pixel_size, 0.0]);
        [iter, zr2] = iterateDD(cr, ci, max_iter);
      } else {
        const cr = tile_origin_re_f + px * pixel_size;
        const ci = tile_origin_im_f - py * pixel_size;
        [iter, zr2] = iterateDouble(cr, ci, max_iter);
      }

      // Fill the step×step block (upscaling for lower passes)
      for (let by = 0; by < step && py + by < TILE; by++) {
        for (let bx = 0; bx < step && px + bx < TILE; bx++) {
          const offset = ((py + by) * TILE + (px + bx)) * 4;
          writePixel(pixels, offset, iter, max_iter, zr2);
        }
      }
    }
  }

  return { epoch, pass, pixels };
}

// ── Message handler ───────────────────────────────────────────────────────────

self.onmessage = function (e) {
  const msg = e.data;
  if (msg.type !== 'tile') return;

  const result = computeTile(msg);

  // Transfer the buffer back zero-copy
  self.postMessage(
    { type: 'tile', id: msg.id, epoch: result.epoch, pass: result.pass, pixels: result.pixels },
    [result.pixels.buffer]
  );
};
