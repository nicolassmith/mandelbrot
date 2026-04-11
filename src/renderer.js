// World-space tile renderer.
//
// Coordinate system:
//  - world_origin_re/im: complex coordinate at world-pixel (0, 0).
//    Pan-independent — tiles computed from this are valid through panning.
//  - panX/panY (integer): world-pixel of viewport top-left.
//    Tile (tx,ty) draws at screen (tx*TILE - panX, ty*TILE - panY).
//
// Zoom flow:
//  render() increments the epoch, cancels in-flight work, repaints from cache
//  immediately (so the canvas always shows something), then queues new tiles.
//  flush() paints newly arrived tiles on top as they stream in.
//
// Pan flow:
//  flush() detects panX/panY change → full repaint from cache at new positions.
//  New tiles paint on top incrementally.

const TILE = 256;
const MARGIN = 2;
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

    // Tile cache: "tx:ty:pass" → { epoch, offscreen: OffscreenCanvas }
    this._cache = new Map();
    this._cacheOrder = [];

    this._queue = [];
    this._inflight = new Map();
    this._inflightKeys = new Set();
    this._nextId = 0;

    // Set of passKeys that have new tile data ready to paint.
    this._pendingPaints = new Set();

    this._epoch = 0;
    this._state = null;
    this._lastEnqueuedRange = null;

    this.panX = 0;
    this.panY = 0;

    // Canvas-transform preview state (wheel zoom)
    this._displayScale = 1;
    this._displayOx    = 0;
    this._displayOy    = 0;

    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  // Called on every zoom commit or resize: new epoch, cancels queued work,
  // repaints from cache, then re-queues tiles for the new zoom level.
  render(state, panX, panY) {
    this._state = { ...state };
    this.panX = panX;
    this.panY = panY;
    this._displayScale = 1;
    this._displayOx    = 0;
    this._displayOy    = 0;

    this._epoch++;
    this._queue = [];
    this._lastEnqueuedRange = null;
    this._pendingPaints.clear();
    this._enqueueVisible(state, panX, panY);
    this._repaintCanvas();
    this._dispatch();
  }

  // Called during a wheel scroll burst: scales cached tiles around (ox, oy)
  // without starting a new epoch or touching the tile queue.
  previewWithTransform(panX, panY, scale, ox, oy) {
    if (!this._state) return;
    this.panX = panX;
    this.panY = panY;
    this._displayScale = scale;
    this._displayOx    = ox;
    this._displayOy    = oy;
    this._repaintCanvas();
  }

  // Called every RAF frame. Paints newly arrived tiles on top of existing content.
  // On pan change: full repaint from cache at new positions (clears then repaints).
  flush(panX, panY) {
    if (!this._state) return;

    const panChanged = panX !== this.panX || panY !== this.panY;
    this.panX = panX;
    this.panY = panY;

    if (panChanged) {
      if (this._needsNewTiles(panX, panY)) {
        this._enqueueVisible(this._state, panX, panY);
        this._dispatch();
      }
      // Full repaint: tiles need to move to new screen positions.
      this._repaintCanvas();
      this._pendingPaints.clear();
    } else if (this._pendingPaints.size > 0) {
      // Paint newly arrived tiles ON TOP of existing canvas content.
      const s  = this._displayScale;
      const ox = this._displayOx;
      const oy = this._displayOy;
      if (s !== 1) this.ctx.setTransform(s, 0, 0, s, ox * (1 - s), oy * (1 - s));
      for (const pk of this._pendingPaints) {
        const parts = pk.split(':');
        this._paintBestTile(parseInt(parts[0], 10), parseInt(parts[1], 10));
      }
      if (s !== 1) this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this._pendingPaints.clear();
    }
  }

  hasPendingPaints() { return this._pendingPaints.size > 0; }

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
        // hasCached=0 means completely empty (no data from any pass/epoch) → sorts first.
        const hasCached = PASSES.some(p => this._cache.has(this._passKey(tx, ty, p))) ? 1 : 0;
        for (const pass of PASSES) {
          const pk = this._passKey(tx, ty, pass);
          const cached = this._cache.get(pk);
          if (cached && cached.epoch === this._epoch) continue;
          if (this._inflightKeys.has(pk + ':' + this._epoch)) continue;
          const dist = Math.abs(tx - centerTx) + Math.abs(ty - centerTy);
          toEnqueue.push({ tx, ty, pass, passKey: pk, dist, hasCached });
        }
      }
    }

    // Breadth-first by pass, with empty tiles before already-previewed tiles.
    toEnqueue.sort((a, b) => a.pass - b.pass || a.hasCached - b.hasCached || a.dist - b.dist);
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
        world_origin_re_hi: s.world_origin_re_hi,
        world_origin_re_lo: s.world_origin_re_lo,
        world_origin_im_hi: s.world_origin_im_hi,
        world_origin_im_lo: s.world_origin_im_lo,
        zoom_factor: s.zoom_factor,
        max_iter: s.max_iter,
        canvas_w: s.canvas_w,
        canvas_h: s.canvas_h,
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
      // Only schedule a paint for current-epoch tiles; stale arrivals update
      // the cache for future repaints but must not overwrite in-progress work.
      if (msg.epoch === this._epoch) {
        this._pendingPaints.add(req.passKey);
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

  _repaintCanvas() {
    const { canvas_w, canvas_h } = this._state;
    const { panX, panY } = this;
    const s  = this._displayScale;
    const ox = this._displayOx;
    const oy = this._displayOy;

    // Reset transform BEFORE clearing — critical to prevent snap-back.
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas_w, canvas_h);

    if (s !== 1) {
      this.ctx.setTransform(s, 0, 0, s, ox * (1 - s), oy * (1 - s));
    }

    const txMin = Math.floor(panX / TILE) - 1;
    const tyMin = Math.floor(panY / TILE) - 1;
    const txMax = Math.floor((panX + canvas_w - 1) / TILE) + 1;
    const tyMax = Math.floor((panY + canvas_h - 1) / TILE) + 1;

    for (let ty = tyMin; ty <= tyMax; ty++) {
      for (let tx = txMin; tx <= txMax; tx++) {
        this._paintBestTile(tx, ty);
      }
    }

    if (s !== 1) {
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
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
