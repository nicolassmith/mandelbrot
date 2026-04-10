// Double-double arithmetic: represent a value as two IEEE 754 doubles [hi, lo]
// where the true value ≈ hi + lo.  Gives ~31 significant decimal digits.
// All functions are pure and operate on plain two-element arrays.
//
// Algorithm: Dekker / Knuth / Shewchuk two-sum and two-product.

export function dd_from(n) {
  return [n, 0.0];
}

export function dd_to_num(a) {
  return a[0] + a[1];
}

// Knuth two-sum: exact result of a+b as [hi, lo]
function two_sum(a, b) {
  const s = a + b;
  const v = s - a;
  const e = (a - (s - v)) + (b - v);
  return [s, e];
}

// Dekker split: split a float into two ~26-bit halves
const SPLITTER = 134217729.0; // 2^27 + 1
function two_split(a) {
  const t = SPLITTER * a;
  const hi = t - (t - a);
  const lo = a - hi;
  return [hi, lo];
}

// Exact product of two doubles as [hi, lo]
function two_product(a, b) {
  const p = a * b;
  const [ahi, alo] = two_split(a);
  const [bhi, blo] = two_split(b);
  const e = ((ahi * bhi - p) + ahi * blo + alo * bhi) + alo * blo;
  return [p, e];
}

// dd + dd
export function dd_add(a, b) {
  const [shi, slo] = two_sum(a[0], b[0]);
  const [thi, tlo] = two_sum(a[1], b[1]);
  const c = slo + thi;
  const [vhi, vlo] = two_sum(shi, c);
  const w = tlo + vlo;
  const [rhi, rlo] = two_sum(vhi, w);
  return [rhi, rlo];
}

// dd - dd
export function dd_sub(a, b) {
  return dd_add(a, [-b[0], -b[1]]);
}

// dd * dd
export function dd_mul(a, b) {
  const [phi, plo] = two_product(a[0], b[0]);
  const e = a[0] * b[1] + a[1] * b[0] + plo;
  const [rhi, rlo] = two_sum(phi, e);
  return [rhi, rlo];
}

// dd * scalar (faster than dd_mul when one operand is a plain number)
export function dd_scale(a, s) {
  const [phi, plo] = two_product(a[0], s);
  const e = a[1] * s + plo;
  const [rhi, rlo] = two_sum(phi, e);
  return [rhi, rlo];
}

// dd + scalar
export function dd_add_scalar(a, s) {
  return dd_add(a, [s, 0.0]);
}

// Compare: returns negative, zero, or positive
export function dd_cmp(a, b) {
  const d = a[0] - b[0];
  return d !== 0 ? d : a[1] - b[1];
}

// Absolute value squared of complex dd (re, im) — returns a plain number
// (used for escape-radius check; at escape time |z|^2 > 4, hi alone suffices)
export function dd_abs2_approx(re, im) {
  return re[0] * re[0] + im[0] * im[0];
}
