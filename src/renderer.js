// World-space tile renderer.
//
// Architecture:
//  - Tiles live at fixed world-pixel coordinates relative to the tile grid origin.
//    panX/panY = how far (in pixels) the viewport has moved from the grid origin.
//    Tile (tx,ty) draws at screen position (tx*TILE - panX, ty*TILE - panY).
//  - Pan never recomputes tiles — it only changes panX/panY.
//    The RAF loop repaints the canvas from the cache at the new offset.
//  - Buffer: MARGIN extra tiles are kept loaded beyond the visible viewport edge.
//    New tiles are only requested when pan nears the buffer boundary.
//  - Zoom: epoch++ and full re-queue (caller applies CSS scale for instant feedback).

const TILE = 256;
const MARGIN = 2;           // extra tiles to keep loaded beyond each viewport edge
const MAX_CACHE = 1024;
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

    // Tile cache keyed by "tx:ty:pass" (world-grid tile coords, not screen coords)
    this._cache = new Map();
    this._cacheOrder = [];

    this._queue = [];
    this._inflight = new Map();       // requestId → { workerIdx, passKey, epoch }
    this._inflightKeys = new Set();   // "passKey:epoch" for O(1) dedup
    this._nextId = 0;
    this._pendingPaints = true;

    this._epoch = 0;
    this._state = null;
    this._lastEnqueuedRange = null;

    // Current pan offset: tile (tx,ty) renders at (tx*TILE - panX, ty*TILE - panY)
    this.panX = 0;
    this.panY = 0;

    // Dark background
    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  // Called when zoom or canvas size changes (not on plain pan).
  // Bumps epoch, clears queue, re-enqueues all tiles.
  render(state, panX, panY) {
    this._state = { ...state };
    this.panX = panX;
    this.panY = panY;

    this._epoch++;
    this._queue = [];
    this._lastEnqueuedRange = null;
    this._enqueueVisible(state, panX, panY);
    this._pendingPaints = true;
    this._dispatch();
  }

  // Called every RAF frame (pan or tile arrival). Repaints canvas at current pan.
  flush(panX, panY) {
    if (!this._state) return;

    const panChanged = panX !== this.panX || panY !== this.panY;
    this.panX = panX;
    this.panY = panY;

    // Enqueue newly visible tiles if pan approached the buffer edge
    if (panChanged && this._needsNewTiles(panX, panY)) {
      this._enqueueVisible(this._state, panX, panY);
      this._dispatch();
    }

    if (this._pendingPaints || panChanged) {
      this._repaintCanvas();
      this._pendingPaints = false;
    }
  }

  hasPendingPaints() { return this._pendingPaints; }

  // ── Private ─────────────────────────────────────────────────────────────────

  _passKey(tx, ty, pass) { return `${tx}:${ty}:${pass}`; }

  _tileRange(state, panX, panY) {
    const { canvas_w, canvas_h } = state;
    return {
      txMin: Math.floor(panX / TILE) - MARGIN,
      tyMin: Math.floor(panY / TILE) - MARGIN,
      txMax: Math.floor((panX + canvas_w - 1) / TILE) + MARGIN,
      tyMax: Math.floor((panY + canvas_h - 1) / TILE) + MARGIN,
    };
  }

  _needsNewTiles(panX, panY) {
    if (!this._lastEnqueuedRange || !this._state) return true;
    const r = this._tileRange(this._state, panX, panY);
    const lr = this._lastEnqueuedRange;
    return r.txMin < lr.txMin || r.tyMin < lr.tyMin ||
           r.txMax > lr.txMax || r.tyMax > lr.tyMax;
  }

  _enqueueVisible(state, panX, panY) {
    const range = this._tileRange(state, panX, panY);
    this._lastEnqueuedRange = range;
    const { txMin, tyMin, txMax, tyMax } = range;

    const centerTx = Math.floor((panX + state.canvas_w / 2) / TILE);
    const centerTy = Math.floor((panY + state.canvas_h / 2) / TILE);

    const toEnqueue = [];
    for (let ty = tyMin; ty <= tyMax; ty++) {
      for (let tx = txMin; tx <= txMax; tx++) {
        for (const pass of PASSES) {
          const pk = this._passKey(tx, ty, pass);
          const cached = this._cache.get(pk);
          if (cached && cached.epoch === this._epoch) continue;
          if (this._inflightKeys.has(pk + ':' + this._epoch)) continue;
          const dist = Math.abs(tx - centerTx) + Math.abs(ty - centerTy);
          toEnqueue.push({ tx, ty, pass, passKey: pk, dist });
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

      const s = this._state;
      this._workers[i].postMessage({
        type: 'tile', id,
        tx: req.tx, ty: req.ty,
        epoch: this._epoch, pass: req.pass,
        center_re_hi: s.center_re_hi, center_re_lo: s.center_re_lo,
        center_im_hi: s.center_im_hi, center_im_lo: s.center_im_lo,
        zoom_factor: s.zoom_factor, max_iter: s.max_iter,
        canvas_w: s.canvas_w, canvas_h: s.canvas_h,
        panX: this.panX, panY: this.panY,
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
      this._pendingPaints = true;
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

  _repaintCanvas() {
    const { canvas_w, canvas_h } = this._state;
    const { panX, panY } = this;

    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas_w, canvas_h);

    const txMin = Math.floor(panX / TILE) - 1;
    const tyMin = Math.floor(panY / TILE) - 1;
    const txMax = Math.floor((panX + canvas_w - 1) / TILE) + 1;
    const tyMax = Math.floor((panY + canvas_h - 1) / TILE) + 1;

    for (let ty = tyMin; ty <= tyMax; ty++) {
      for (let tx = txMin; tx <= txMax; tx++) {
        this._paintBestTile(tx, ty);
      }
    }
  }

  _paintBestTile(tx, ty) {
    const screenX = tx * TILE - this.panX;
    const screenY = ty * TILE - this.panY;
    for (const pass of [3, 2, 1]) {
      const entry = this._cache.get(this._passKey(tx, ty, pass));
      if (entry) {
        this.ctx.drawImage(entry.offscreen, screenX, screenY);
        return;
      }
    }
  }
}
