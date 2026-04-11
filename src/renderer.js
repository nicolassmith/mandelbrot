// World-space tile renderer.
//
// Coordinate system:
//  - world_origin_re/im: complex coordinate at world-pixel (0, 0).
//    Pan-independent — tiles computed from this are valid through panning.
//  - panX/panY (integer): world-pixel of viewport top-left.
//    Tile (tx,ty) draws at screen (tx*TILE - panX, ty*TILE - panY).
//
// Zoom flow (two modes):
//  Preview — previewWithTransform(): scales cached tiles via ctx.setTransform
//    for instant visual feedback during wheel/pinch; no new epoch.
//  Commit  — render(): backdrop snapshot drawn scaled as background; new epoch
//    starts and tiles stream in at scale=1 replacing the backdrop progressively.
//    Pass=1 (coarse) is skipped when a backdrop is active since the backdrop
//    looks better.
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

    // Canvas-transform preview state (wheel scroll burst)
    this._displayScale = 1;
    this._displayOx    = 0;
    this._displayOy    = 0;

    // Backdrop: snapshot of canvas taken at zoom-command time, drawn scaled
    // while new-epoch tiles stream in and replace it progressively.
    // ctx.setTransform(_backdropScale, 0, 0, _backdropScale, _backdropTx, _backdropTy)
    this._backdrop      = null;
    this._backdropScale = 1;
    this._backdropTx    = 0;
    this._backdropTy    = 0;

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

    // Drop a stale backdrop if the canvas was resized (dimensions mismatch).
    if (this._backdrop &&
        (this._backdrop.width !== state.canvas_w ||
         this._backdrop.height !== state.canvas_h)) {
      this._backdrop = null;
    }

    this._epoch++;
    this._queue = [];
    this._lastEnqueuedRange = null;
    this._pendingPaints.clear();
    // Skip pass=1 (8-pixel blocks) when a backdrop is active — the scaled
    // backdrop looks better than pass=1, so start filling in at pass=2.
    this._enqueueVisible(state, panX, panY, this._backdrop ? 2 : 1);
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
    this._backdrop     = null; // live wheel preview overrides any static backdrop
    this._repaintCanvas();
  }

  // Snapshot the current canvas as a scaled backdrop used while new-epoch
  // tiles stream in.  Call BEFORE applyZoomState / render().
  //
  // The backdrop is drawn with ctx.setTransform(scale, 0, 0, scale, btx, bty)
  // where btx/bty map source point (ox, oy) to destination (destX, destY):
  //   btx = destX - scale * ox,  bty = destY - scale * oy
  //
  // Common callers:
  //   startZoomPreview(1, 0, 0)       — scale=1, identity: snapshot already
  //                                     shows the scaled view (wheel commit)
  //   startZoomPreview(f, cx, cy)     — snapshot scaled f× around (cx, cy)
  //                                     (button / dblclick zoom)
  startZoomPreview(scale, ox, oy, destX = ox, destY = oy) {
    if (!this._state) return;
    const { canvas_w, canvas_h } = this._state;
    const bk = new OffscreenCanvas(canvas_w, canvas_h);
    bk.getContext('2d').drawImage(this.canvas, 0, 0);
    this._backdrop      = bk;
    this._backdropScale = scale;
    this._backdropTx    = destX - scale * ox;
    this._backdropTy    = destY - scale * oy;
  }

  // Called every RAF frame. Paints newly arrived tiles on top of existing content.
  // On pan change: full repaint from cache at new positions (clears then repaints).
  flush(panX, panY) {
    if (!this._state) return;

    const panChanged = panX !== this.panX || panY !== this.panY;
    this.panX = panX;
    this.panY = panY;

    if (panChanged) {
      // Drop backdrop on pan — it was captured at the old pan position.
      this._backdrop = null;
      if (this._needsNewTiles(panX, panY)) {
        this._enqueueVisible(this._state, panX, panY);
        this._dispatch();
      }
      // Full repaint: tiles need to move to new screen positions.
      this._repaintCanvas();
      this._pendingPaints.clear();
    } else if (this._pendingPaints.size > 0) {
      if (this._backdrop) {
        // Backdrop active: paint only current-epoch tiles so they replace the
        // backdrop without disturbing old-epoch tiles that are at wrong positions.
        for (const pk of this._pendingPaints) {
          const parts = pk.split(':');
          this._paintCurrentEpochTile(parseInt(parts[0], 10), parseInt(parts[1], 10));
        }
      } else {
        // Normal: paint newly arrived tiles on top with wheel-preview transform.
        const s  = this._displayScale;
        const ox = this._displayOx;
        const oy = this._displayOy;
        if (s !== 1) this.ctx.setTransform(s, 0, 0, s, ox * (1 - s), oy * (1 - s));
        for (const pk of this._pendingPaints) {
          const parts = pk.split(':');
          this._paintBestTile(parseInt(parts[0], 10), parseInt(parts[1], 10));
        }
        if (s !== 1) this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      }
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

  _enqueueVisible(state, panX, panY, minPass = 1) {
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
          if (pass < minPass) continue;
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
    // Replace (not append) so pan doesn't leave old pass=2/3 refinements ahead
    // of new pass=1 tiles for blank areas in the freshly revealed region.
    toEnqueue.sort((a, b) => a.pass - b.pass || a.hasCached - b.hasCached || a.dist - b.dist);
    this._queue = toEnqueue;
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

    // Always clear the full canvas first (identity transform).
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas_w, canvas_h);

    const txMin = Math.floor(panX / TILE) - 1;
    const tyMin = Math.floor(panY / TILE) - 1;
    const txMax = Math.floor((panX + canvas_w - 1) / TILE) + 1;
    const tyMax = Math.floor((panY + canvas_h - 1) / TILE) + 1;

    if (this._backdrop) {
      // Draw the backdrop (pre-zoom snapshot) with its stored transform.
      this.ctx.setTransform(this._backdropScale, 0, 0, this._backdropScale,
                            this._backdropTx, this._backdropTy);
      this.ctx.drawImage(this._backdrop, 0, 0);
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);

      // Paint current-epoch tiles at scale=1 on top — they're correct for the
      // new zoom level and progressively replace the backdrop.
      for (let ty = tyMin; ty <= tyMax; ty++)
        for (let tx = txMin; tx <= txMax; tx++)
          this._paintCurrentEpochTile(tx, ty);
    } else {
      // Normal repaint: wheel-preview transform (if active) + best available tiles.
      const s  = this._displayScale;
      const ox = this._displayOx;
      const oy = this._displayOy;
      if (s !== 1) this.ctx.setTransform(s, 0, 0, s, ox * (1 - s), oy * (1 - s));
      for (let ty = tyMin; ty <= tyMax; ty++)
        for (let tx = txMin; tx <= txMax; tx++)
          this._paintBestTile(tx, ty);
      if (s !== 1) this.ctx.setTransform(1, 0, 0, 1, 0, 0);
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

  // Like _paintBestTile but only draws tiles from the current epoch.
  // Used during backdrop mode so old-epoch tiles don't overwrite the backdrop.
  _paintCurrentEpochTile(tx, ty) {
    const screenX = tx * TILE - this.panX;
    const screenY = ty * TILE - this.panY;
    for (const pass of [3, 2, 1]) {
      const entry = this._cache.get(this._passKey(tx, ty, pass));
      if (entry && entry.epoch === this._epoch) {
        this.ctx.drawImage(entry.offscreen, screenX, screenY);
        return;
      }
    }
  }
}
