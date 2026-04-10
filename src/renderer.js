// Tile manager, worker pool, and canvas compositor.
//
// Smoothness design:
//  - Tiles are cached as OffscreenCanvas so subsequent drawImage calls are GPU-composited.
//  - Worker messages queue into _pendingPaints; painting is flushed by the app's RAF loop.
//  - Full canvas repaint (_paintCanvas) only happens on epoch change (view change), not every frame.
//  - Inflight lookup uses a Set for O(1) instead of O(n) linear scan.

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

    // Tile cache: passKey → { epoch, offscreen: OffscreenCanvas }
    // Keyed WITHOUT epoch so stale tiles stay visible as placeholders during navigation.
    this._cache = new Map();
    this._cacheOrder = []; // LRU insertion order

    // Pending queue of tile request descriptors
    this._queue = [];

    // Inflight tracking
    this._inflight = new Map();       // requestId → { workerIdx, passKey, epoch }
    this._inflightKeys = new Set();   // O(1) lookup: "passKey:epoch"
    this._nextId = 0;

    // Tiles whose OffscreenCanvas arrived since last RAF flush
    this._pendingPaints = new Set();  // Set<passKey>

    this._epoch = 0;
    this._lastState = null;
  }

  // Called from the RAF loop whenever state has changed.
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
      this._queue = [];
      this._lastState = { ...state };
      this._enqueueVisible(state);
      this._paintCanvas(state);       // full repaint only on view change
    }

    this._dispatch();
  }

  // Called from the RAF loop when state hasn't changed but tiles arrived.
  flushPendingTiles() {
    if (this._pendingPaints.size === 0) return;
    for (const pk of this._pendingPaints) this._paintBestTile(pk);
    this._pendingPaints.clear();
  }

  hasPendingTiles() {
    return this._pendingPaints.size > 0;
  }

  // ── Private ────────────────────────────────────────────────────────────────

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

          // Already have a fresh tile for this pass?
          const cached = this._cache.get(pk);
          if (cached && cached.epoch === this._epoch) continue;

          // Already inflight for this epoch? — O(1) Set lookup
          if (this._inflightKeys.has(pk + ':' + this._epoch)) continue;

          const dist = Math.abs(tx - centerTx) + Math.abs(ty - centerTy);
          toEnqueue.push({ tx, ty, pass, passKey: pk, dist, state: { ...state } });
        }
      }
    }

    // Pass 1 across the whole view first (instant rough preview), then refine by distance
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
    if (req) this._inflightKeys.delete(req.passKey + ':' + req.epoch);

    if (!req) { this._dispatch(); return; }

    // Accept if at least as fresh as what's cached (prevents old slow requests overwriting newer tiles).
    const existing = this._cache.get(req.passKey);
    if (!existing || msg.epoch >= existing.epoch) {
      // Convert to OffscreenCanvas once — subsequent drawImage calls are GPU-composited.
      const imageData = new ImageData(msg.pixels, TILE, TILE);
      const offscreen = new OffscreenCanvas(TILE, TILE);
      offscreen.getContext('2d').putImageData(imageData, 0, 0);
      this._cacheSet(req.passKey, { epoch: msg.epoch, offscreen });

      // Queue for RAF-synchronized paint, not immediate.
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
    // Clear any pending paints that are now subsumed by the full repaint.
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
