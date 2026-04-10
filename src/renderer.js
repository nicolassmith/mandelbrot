// World-space tile renderer.
//
// Coordinate system:
//  - world_origin_re/im: complex coordinate at world-pixel (0, 0).
//    Pan-independent — tiles computed from this are valid through panning.
//  - panX/panY (integer): world-pixel of viewport top-left.
//    Tile (tx,ty) draws at screen (tx*TILE - panX, ty*TILE - panY).
//
// Zoom flow:
//  1. Caller accumulates cssScale and calls bakeTransform() to bake it into pixels.
//  2. render() is called: epoch++, tiles re-queued. Canvas shows baked content.
//  3. New tiles arrive and are painted ON TOP of baked content via flush().
//     (No full-clear between zoom and tile arrival — baked image persists.)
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

    // Scratch buffer for bakeTransform
    this._bakeBuf = new OffscreenCanvas(1, 1);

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

    this.ctx.fillStyle = '#111';
    this.ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  // Bake the current CSS visual transform into canvas pixels so the canvas
  // already shows the correct (approximately) content when the CSS is reset.
  // CSS transform was: transformOrigin=(ox,oy), transform=translate(dx,dy) scale(s)
  // Equivalent canvas affine: setTransform(s, 0, 0, s, dx*s+ox*(1-s), dy*s+oy*(1-s))
  bakeTransform(dx, dy, scale, ox, oy) {
    if (dx === 0 && dy === 0 && scale === 1) return;

    const { canvas, ctx } = this;
    const w = canvas.width, h = canvas.height;

    this._bakeBuf.width  = w;
    this._bakeBuf.height = h;
    this._bakeBuf.getContext('2d').drawImage(canvas, 0, 0);

    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, w, h);
    ctx.setTransform(scale, 0, 0, scale,
      dx * scale + ox * (1 - scale),
      dy * scale + oy * (1 - scale));
    ctx.drawImage(this._bakeBuf, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  // Called on zoom or resize: new epoch, clears queue, re-enqueues all tiles.
  // Does NOT repaint the canvas — caller has already baked the CSS transform.
  // Only repaints if canvas size changed (browser clears canvas on resize).
  render(state, panX, panY) {
    const prev = this._state;
    this._state = { ...state };
    this.panX = panX;
    this.panY = panY;

    this._epoch++;
    this._queue = [];
    this._lastEnqueuedRange = null;
    this._pendingPaints.clear();
    this._enqueueVisible(state, panX, panY);

    // Canvas is cleared by browser on resize — repaint from cache immediately
    if (!prev || prev.canvas_w !== state.canvas_w || prev.canvas_h !== state.canvas_h) {
      this._repaintCanvas();
    }

    this._dispatch();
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
      // Full repaint: tiles need to move to new screen positions
      this._repaintCanvas();
      this._pendingPaints.clear();
    } else if (this._pendingPaints.size > 0) {
      // Paint only the newly arrived tiles ON TOP of existing canvas content.
      // This preserves the baked zoom image and streams new tiles over it.
      for (const pk of this._pendingPaints) {
        const parts = pk.split(':');
        this._paintBestTile(parseInt(parts[0], 10), parseInt(parts[1], 10));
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
