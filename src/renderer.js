// Tile manager, worker pool, and canvas compositor.
// Tiles are cached without epoch so stale tiles remain visible as placeholders
// during navigation (no black flash), replaced as new tiles arrive.

const TILE = 256;
const MAX_CACHE = 512;
const MAX_WORKERS = Math.min(navigator.hardwareConcurrency || 4, 8);
const PASSES = [1, 2, 3];

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    // Worker pool
    this._workers = [];
    this._workerBusy = [];
    for (let i = 0; i < MAX_WORKERS; i++) {
      const w = new Worker('./src/worker.js');
      w.onmessage = (e) => this._onWorkerMessage(i, e.data);
      this._workers.push(w);
      this._workerBusy.push(false);
    }

    // Tile cache keyed WITHOUT epoch: "tx:ty:pass" → { epoch, imageData }
    // Stale tiles remain visible as placeholders until fresher ones arrive.
    this._cache = new Map();
    this._cacheOrder = []; // insertion-order keys for LRU eviction

    // Pending queue of request descriptors
    this._queue = [];

    // Inflight: requestId → { workerIdx, passKey, epoch }
    this._inflight = new Map();
    this._nextId = 0;

    // Current view epoch — bumped on every view change
    this._epoch = 0;
    this._lastState = null;
  }

  // Called by app.js whenever view state may have changed.
  render(state) {
    const changed = !this._lastState ||
      this._lastState.center_re_hi !== state.center_re_hi ||
      this._lastState.center_re_lo !== state.center_re_lo ||
      this._lastState.center_im_hi !== state.center_im_hi ||
      this._lastState.center_im_lo !== state.center_im_lo ||
      this._lastState.zoom_factor  !== state.zoom_factor  ||
      this._lastState.canvas_w     !== state.canvas_w     ||
      this._lastState.canvas_h     !== state.canvas_h;

    if (changed) {
      this._epoch++;
      this._queue = []; // drop pending requests from old view
      this._lastState = { ...state };
      this._enqueueVisible(state);
    }

    this._paintCanvas(state);
    this._dispatch();
  }

  // ── Private ────────────────────────────────────────────────────────────────

  // Cache key does NOT include epoch — stale tiles remain as placeholders.
  _passKey(tx, ty, pass) {
    return `${tx}:${ty}:${pass}`;
  }

  _enqueueVisible(state) {
    const { canvas_w, canvas_h } = state;
    const cols = Math.ceil(canvas_w / TILE) + 2;
    const rows = Math.ceil(canvas_h / TILE) + 2;
    const startTx = -1;
    const startTy = -1;
    const centerTx = (canvas_w / 2 / TILE) | 0;
    const centerTy = (canvas_h / 2 / TILE) | 0;

    const toEnqueue = [];

    for (let dy = 0; dy < rows; dy++) {
      for (let dx = 0; dx < cols; dx++) {
        const tx = startTx + dx;
        const ty = startTy + dy;

        for (const pass of PASSES) {
          const pk = this._passKey(tx, ty, pass);

          // Skip if we already have a fresh tile for this pass
          const cached = this._cache.get(pk);
          if (cached && cached.epoch === this._epoch) continue;

          // Skip if already inflight for current epoch
          let inflight = false;
          for (const req of this._inflight.values()) {
            if (req.passKey === pk && req.epoch === this._epoch) { inflight = true; break; }
          }
          if (inflight) continue;

          const dist = Math.abs(tx - centerTx) + Math.abs(ty - centerTy);
          toEnqueue.push({ tx, ty, pass, passKey: pk, dist, state: { ...state } });
        }
      }
    }

    // Pass 1 tiles first (instant rough preview across entire view), then by distance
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

      const s = req.state;
      this._workers[i].postMessage({
        type: 'tile',
        id,
        tx: req.tx,
        ty: req.ty,
        epoch: this._epoch,
        pass: req.pass,
        center_re_hi: s.center_re_hi,
        center_re_lo: s.center_re_lo,
        center_im_hi: s.center_im_hi,
        center_im_lo: s.center_im_lo,
        zoom_factor:  s.zoom_factor,
        max_iter:     s.max_iter,
        canvas_w:     s.canvas_w,
        canvas_h:     s.canvas_h,
      });
    }
  }

  _onWorkerMessage(workerIdx, msg) {
    this._workerBusy[workerIdx] = false;

    const req = this._inflight.get(msg.id);
    this._inflight.delete(msg.id);

    if (!req) { this._dispatch(); return; }

    // Accept the result if it is for a view at least as recent as what we have cached.
    // This prevents an old slow request from overwriting a fresher tile.
    const existing = this._cache.get(req.passKey);
    if (!existing || msg.epoch >= existing.epoch) {
      const imageData = new ImageData(msg.pixels, TILE, TILE);
      this._cacheSet(req.passKey, { epoch: msg.epoch, imageData });

      // Paint this tile immediately if it belongs to the current view
      if (msg.epoch === this._epoch && this._lastState) {
        this._paintBestTile(req.passKey, this._lastState);
      }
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

  _paintCanvas(state) {
    const { canvas_w, canvas_h } = state;
    const cols = Math.ceil(canvas_w / TILE) + 2;
    const rows = Math.ceil(canvas_h / TILE) + 2;

    // Clear only once per full repaint (called on resize/epoch change).
    // During tile-by-tile updates we use _paintBestTile instead.
    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas_w, canvas_h);

    for (let dy = 0; dy < rows; dy++) {
      for (let dx = 0; dx < cols; dx++) {
        const tx = -1 + dx;
        const ty = -1 + dy;
        this._paintBestTile(this._passKey(tx, ty, 1), state);
      }
    }
  }

  // Paint the best available pass for the tile identified by any of its passKeys.
  _paintBestTile(anyPassKey, state) {
    const parts = anyPassKey.split(':');
    const tx = parseInt(parts[0], 10);
    const ty = parseInt(parts[1], 10);

    // Try passes from best to worst
    for (const pass of [3, 2, 1]) {
      const pk = this._passKey(tx, ty, pass);
      const cached = this._cache.get(pk);
      if (cached) {
        this._blitTile(tx, ty, cached.imageData);
        return;
      }
    }
    // No tile available — leave the background colour showing.
  }

  _blitTile(tx, ty, imageData) {
    this.ctx.putImageData(imageData, tx * TILE, ty * TILE);
  }
}
