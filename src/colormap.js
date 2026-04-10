// Smooth coloring and palette generation.
// Exported palette is a Uint8Array of length PALETTE_SIZE * 3 (RGB triples).

export const PALETTE_SIZE = 2048;

// Build a perceptually varied palette by cycling through several hue bands
// with sinusoidal brightness variation.
function buildPalette() {
  const buf = new Uint8Array(PALETTE_SIZE * 3);
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const t = i / PALETTE_SIZE; // 0..1
    // Three overlapping sine waves give smooth, non-banded colour cycling
    const r = Math.sin(Math.PI * (t * 6.0 + 0.0)) * 0.5 + 0.5;
    const g = Math.sin(Math.PI * (t * 6.0 + 0.6)) * 0.5 + 0.5;
    const b = Math.sin(Math.PI * (t * 6.0 + 1.2)) * 0.5 + 0.5;
    buf[i * 3 + 0] = (r * 255) | 0;
    buf[i * 3 + 1] = (g * 255) | 0;
    buf[i * 3 + 2] = (b * 255) | 0;
  }
  return buf;
}

export const PALETTE = buildPalette();

/**
 * Map an escape result to an RGBA pixel written into `out` at `offset`.
 *
 * @param {Uint8ClampedArray} out   - destination RGBA buffer
 * @param {number} offset           - byte offset into out
 * @param {number} iter             - iteration count at escape (or max_iter)
 * @param {number} max_iter
 * @param {number} zr2              - |z|^2 at escape (for smooth colouring)
 */
export function writePixel(out, offset, iter, max_iter, zr2) {
  if (iter === max_iter) {
    // Interior — black
    out[offset]     = 0;
    out[offset + 1] = 0;
    out[offset + 2] = 0;
    out[offset + 3] = 255;
    return;
  }

  // Smooth (continuous) iteration count — eliminates integer banding.
  // smooth = iter - log2(log2(|z|)) + constant
  // We already have |z|^2, so log2(|z|) = log2(|z|^2) / 2
  const log_zr2 = Math.log(zr2);                 // ln(|z|^2)
  const smooth   = iter - Math.log2(log_zr2 * 0.5) + 4.0; // +4 keeps positive

  const idx = ((smooth * 24) | 0) & (PALETTE_SIZE - 1); // 24 = palette speed
  out[offset]     = PALETTE[idx * 3];
  out[offset + 1] = PALETTE[idx * 3 + 1];
  out[offset + 2] = PALETTE[idx * 3 + 2];
  out[offset + 3] = 255;
}
