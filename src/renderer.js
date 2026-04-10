// Tile manager, worker pool, and canvas compositor.
//
// Framebuffer-shift architecture:
//  - On pan/zoom the caller calls bakeTransform() FIRST, which snapshots the
//    current canvas and redraws it with the same matrix that was applied as a
//    CSS transform. The canvas always shows something; new tiles stream on top.
//  - _paintCanvas() (clear + repaint from cache) is only used on resize and
//    initial load, never during normal navigation.
//  - Tiles are cached as OffscreenCanvas for GPU-composited drawImage blitting.
//  - Worker arrivals queue into _pendingPaints; flushed by the RAF loop.
//  - O(1) inflight lookup via _inflightKeys Set.

const TILE = 256;
const MAX_CACHE = 512;
const MAX_WORKERS = Math.min(navigator.hardwareConcurrency || 4, 8);
const PASSES = [1, 2, 3];

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    // Scratch buffer for bakeTransform snapshot
    this._shiftBuf = new OffscreenCanvas(1, 1);

    // Worker pool
    this._workers = [];
    this._workerBusy = [];
    for (let i = 0; i < MAX_WORKERS; i++) {
      const w = new Worker('./src/worker.js');
      w.onmessage = (e) => this._onWorkerMessage(i, e.data);
      this._workers.push(w);
      this._workerBusy.push(false);
    }

    // Tile cache: passKey → { epoch, offscreen: OffscreenCanvas }
    // Keyed WITHOUT epoch so stale tiles survive across view changes as placeholders.
    this._cache = new Map();
    this._cacheOrder = [];

    this._queue = [];
    this._inflight = new Map();       // requestId → { workerIdx, passKey, epoch }
    this._inflightKeys = new Set();   // O(1): "passKey:epoch"
    this._nextId = 0;
    this._pendingPaints = new Set();

    this._epoch = 0;
    this._lastState = null;

    // Paint initial dark background
    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  // Bake the accumulated visual transform (what the CSS transform was showing)
  // into actual canvas pixels. Called by the RAF loop BEFORE render() on every
  // view change. The canvas always has visible content; tiles stream on top.
  //
  // The CSS transform was:
  //   transformOrigin: (ox, oy)
  //   transform: translate(dx, dy) scale(scale)
  //
  // Equivalent canvas setTransform: scale s, translate e/f where
  //   e = dx*s + ox*(1-s),  f = dy*s + oy*(1-s)
  bakeTransform(dx, dy, scale, ox, oy) {
    if (dx === 0 && dy === 0 && scale === 1) return; // identity — nothing to do

    const { canvas, ctx } = this;
    const w = canvas.width, h = canvas.height;

    // Snapshot current canvas into scratch buffer
    this._shiftBuf.width  = w;
    this._shiftBuf.height = h;
    this._shiftBuf.getContext('2d').drawImage(canvas, 0, 0);

    // Redraw with the equivalent affine transform
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, w, h);
    ctx.setTransform(scale, 0, 0, scale,
      dx * scale + ox * (1 - scale),
      dy * scale + oy * (1 - scale));
    ctx.drawImage(this._shiftBuf, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0); // reset to identity
  }

  // Called from the RAF loop when state has changed.
  render(state) {
    const sizeChanged = !this._lastState ||
      this._lastState.canvas_w !== state.canvas_w ||
      this._lastState.canvas_h !== state.canvas_h;

    const viewChanged = !this._lastState ||
      this._lastState.center_re_hi !== state.center_re_hi ||
      this._lastState.center_re_lo !== state.center_re_lo ||
      this._lastState.center_im_hi !== state.center_im_hi ||
      this._lastState.center_im_lo !== state.center_im_lo ||
      this._lastState.zoom_factor  !== state.zoom_factor;

    if (sizeChanged || viewChanged) {
      this._epoch++;
      this._queue = [];
      this._lastState = { ...state };
      this._enqueueVisible(state);

      if (sizeChanged) {
        // Resize wipes the canvas — repaint from cache so content stays visible
        this._paintCanvas(state);
      }
      // For view-only changes: caller has already called bakeTransform();
      // the canvas already shows shifted content, tiles will stream on top.
    }

    this._dispatch();
  }

  // Called from the RAF loop when no state change occurred but tiles arrived.
  flushPendingTiles() {
    for (const pk of this._pendingPaints) this._paintBestTile(pk);
    this._pendingPaints.clear();
  }

  hasPendingTiles() { return this._pendingPaints.size > 0; }

  // ── Private ────────────────────────────────────────────────────────────────

  _passKey(tx, ty, pass) { return `${tx}:${ty}:${pass}`; }

  _enqueueVisible(state) {
    const { canvas_w, canvas_h } = state;
    const cols = Math.ceil(canvas_w / TILE) + 2;
    const rows = Math.ceil(canvas_h / TILE) + 2;
    const centerTx = (canvas_w / 2 / TILE) | 0;
    const centerTy = (canvas_h / 2 / TILE) | 0;

    const toEnqueue = [];

    for (let dy = 0; dy < rows; dy++) {
      for (let dx = 0; dx < cols; dx++) {
        const tx = -1 + dx, ty = -1 + dy;

        for (const pass of PASSES) {
          const pk = this._passKey(tx, ty, pass);

          const cached = this._cache.get(pk);
          if (cached && cached.epoch === this._epoch) continue;
          if (this._inflightKeys.has(pk + ':' + this._epoch)) continue;

          const dist = Math.abs(tx - centerTx) + Math.abs(ty - centerTy);
          toEnqueue.push({ tx, ty, pass, passKey: pk, dist, state: { ...state } });
        }
      }
    }

    toEnqueue.sort((a, b) => a.pass - b.pass || a.dist - b.dist);
    this._queue.push(...toEnqueue);
  }

  _dispatch() {
    for (let i = 0; i < this._workers.length; i++) {
      if (this._workerBusy[i]) continue;
      const req = this._queue.shift();
      if (!req) break;

      this._workerBusy[i] = true;
      const id = this._nextId++;
      this._inflight.set(id, { workerIdx: i, passKey: req.passKey, epoch: this._epoch });
      this._inflightKeys.add(req.passKey + ':' + this._epoch);

      const s = req.state;
      this._workers[i].postMessage({
        type: 'tile', id,
        tx: req.tx, ty: req.ty,
        epoch: this._epoch, pass: req.pass,
        center_re_hi: s.center_re_hi, center_re_lo: s.center_re_lo,
        center_im_hi: s.center_im_hi, center_im_lo: s.center_im_lo,
        zoom_factor: s.zoom_factor, max_iter: s.max_iter,
        canvas_w: s.canvas_w, canvas_h: s.canvas_h,
      });
    }
  }

  _onWorkerMessage(workerIdx, msg) {
    this._workerBusy[workerIdx] = false;

    const req = this._inflight.get(msg.id);
    this._inflight.delete(msg.id);
    if (req) this._inflightKeys.delete(req.passKey + ':' + req.epoch);

    if (!req) { this._dispatch(); return; }

    const existing = this._cache.get(req.passKey);
    if (!existing || msg.epoch >= existing.epoch) {
      const imageData = new ImageData(msg.pixels, TILE, TILE);
      const offscreen = new OffscreenCanvas(TILE, TILE);
      offscreen.getContext('2d').putImageData(imageData, 0, 0);
      this._cacheSet(req.passKey, { epoch: msg.epoch, offscreen });
      this._pendingPaints.add(req.passKey);
    }

    this._dispatch();
  }

  _cacheSet(key, value) {
    if (!this._cache.has(key)) {
      if (this._cache.size >= MAX_CACHE) {
        const oldest = this._cacheOrder.shift();
        this._cache.delete(oldest);
      }
      this._cacheOrder.push(key);
    }
    this._cache.set(key, value);
  }

  // Full repaint from cache — only called on resize / initial load.
  _paintCanvas(state) {
    const { canvas_w, canvas_h } = state;
    const cols = Math.ceil(canvas_w / TILE) + 2;
    const rows = Math.ceil(canvas_h / TILE) + 2;

    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas_w, canvas_h);

    for (let dy = 0; dy < rows; dy++) {
      for (let dx = 0; dx < cols; dx++) {
        this._paintBestTile(this._passKey(-1 + dx, -1 + dy, 1));
      }
    }
    this._pendingPaints.clear();
  }

  _paintBestTile(anyPassKey) {
    const parts = anyPassKey.split(':');
    const tx = parseInt(parts[0], 10);
    const ty = parseInt(parts[1], 10);

    for (const pass of [3, 2, 1]) {
      const entry = this._cache.get(this._passKey(tx, ty, pass));
      if (entry) {
        this.ctx.drawImage(entry.offscreen, tx * TILE, ty * TILE);
        return;
      }
    }
  }
}
