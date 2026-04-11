// World-space tile renderer.
//
// Coordinate system:
//  - world_origin_re/im: complex coordinate at world-pixel (0, 0).
//    Pan-independent — tiles computed from this are valid through panning.
//  - panX/panY (integer): world-pixel of viewport top-left.
//    Tile (tx,ty) draws at screen (tx*TILE - panX, ty*TILE - panY).
//
// Zoom flow:
//  render() increments the epoch and repaints from cache immediately so the
//  canvas always shows something (old tiles at old detail level). New tiles
//  stream in and are painted on top via flush() as they arrive.
//  previewWithTransform() repaints from cache with a canvas 2D transform applied —
//  used during wheel debounce and discrete zoom animation for smooth visual feedback.
//  The canvas element is always full-screen; ctx.setTransform() scales the drawing
//  within it, so there are never black borders during zoom.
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
    // flush() paints these ON TOP of existing canvas content (no full-clear).
    this._pendingPaints = new Set();

    this._epoch = 0;
    this._state = null;
    this._lastEnqueuedRange = null;

    this.panX = 0;
    this.panY = 0;

    // Display transform: visual scale applied on top of cached tile positions.
    // 1.0 = no transform. >1 = zoom-in preview; <1 = zoom-out preview.
    // Set by previewWithTransform(); reset to 1 by render().
    this._displayScale = 1;
    this._displayOx    = 0;   // zoom focus x (screen coords)
    this._displayOy    = 0;   // zoom focus y

    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  // Called on zoom commit or resize: new epoch, repaints from cache immediately
  // so cached tiles fill the viewport, then re-queues tiles for recomputation.
  //
  // commitScale/Ox/Oy: when called at animation end, pass the final animation
  // scale and focus so the initial cache repaint is visually continuous with the
  // last animation frame. (applyZoomState guarantees old tiles at scale S and
  // new tiles at scale 1 show the same complex content at each screen pixel.)
  // Omit these args for non-animated zoom commits (resize, URL load) where the
  // cache repaint should be at scale 1.
  render(state, panX, panY, commitScale, commitOx, commitOy) {
    this._state = { ...state };
    this.panX = panX;
    this.panY = panY;

    this._epoch++;
    this._queue = [];
    this._lastEnqueuedRange = null;
    this._pendingPaints.clear();
    this._enqueueVisible(state, panX, panY);

    // Apply the commit scale for the initial repaint if provided.
    if (commitScale !== undefined) {
      this._displayScale = commitScale;
      this._displayOx    = commitOx;
      this._displayOy    = commitOy;
    }

    this._repaintCanvas();

    // Reset display transform AFTER the initial repaint.
    // Incoming new-epoch tiles are painted at scale 1 — correct for the new zoom.
    this._displayScale = 1;
    this._displayOx    = 0;
    this._displayOy    = 0;

    this._dispatch();
  }

  // Repaint from cache with a canvas 2D transform applied around focus (ox, oy).
  // scale > 1 = zoom-in preview; scale < 1 = zoom-out preview.
  // For scale < 1, also enqueues edge tiles that become newly visible.
  previewWithTransform(panX, panY, scale, ox, oy) {
    if (!this._state) return;
    this.panX = panX;
    this.panY = panY;
    this._displayScale = scale;
    this._displayOx    = ox;
    this._displayOy    = oy;

    this._repaintCanvas();

    // Pre-enqueue tiles that become visible at the edges during zoom-out.
    if (scale < 1) {
      this._enqueueVisible(this._state, panX, panY);
      this._dispatch();
    }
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
      const s  = this._displayScale;
      const ox = this._displayOx;
      const oy = this._displayOy;

      // Apply the same display transform for incremental tile paints.
      if (s !== 1) {
        this.ctx.setTransform(s, 0, 0, s, ox * (1 - s), oy * (1 - s));
      }

      // Paint newly arrived tiles ON TOP of existing canvas content.
      for (const pk of this._pendingPaints) {
        const parts = pk.split(':');
        this._paintBestTile(parseInt(parts[0], 10), parseInt(parts[1], 10));
      }
      this._pendingPaints.clear();

      if (s !== 1) {
        this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      }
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

    // Expand range when zoomed out so edge tiles are pre-loaded before they
    // become visible. extraTiles = ceil((1/s - 1) * viewport / TILE / 2) + 1.
    const s = this._displayScale;
    if (s < 1 && s > 0) {
      const extra = Math.ceil((1 / s - 1) * Math.max(state.canvas_w, state.canvas_h) / TILE / 2) + 1;
      range.txMin -= extra;
      range.tyMin -= extra;
      range.txMax += extra;
      range.tyMax += extra;
    }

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

    // Breadth-first by pass, with empty tiles (hasCached=0) before already-previewed
    // tiles within each pass tier. This fills blank areas before refining visible ones.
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
      // the cache for future repaints but must not disrupt an in-flight zoom.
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

    // Fill in default coordinates (full canvas, no transform applied yet).
    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas_w, canvas_h);

    // Apply display transform for zoom preview.
    if (s !== 1) {
      this.ctx.setTransform(s, 0, 0, s, ox * (1 - s), oy * (1 - s));
    }

    // Expand tile range when zoomed out so edge tiles fill the newly visible area.
    let extra = 0;
    if (s < 1 && s > 0) {
      extra = Math.ceil((1 / s - 1) * Math.max(canvas_w, canvas_h) / TILE / 2) + 1;
    }

    const txMin = Math.floor(panX / TILE) - 1 - extra;
    const tyMin = Math.floor(panY / TILE) - 1 - extra;
    const txMax = Math.floor((panX + canvas_w - 1) / TILE) + 1 + extra;
    const tyMax = Math.floor((panY + canvas_h - 1) / TILE) + 1 + extra;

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
