/* CleanScan UI */
(function () {
  'use strict';
  const E = self.CSEngine;
  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const nextFrame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
  const uid = () => (Date.now().toString(36) + Math.random().toString(36).slice(2, 10)).replace(/[^a-z0-9]/g, '').slice(-12);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, cls) => `<svg class="ic ${cls || ''}"><use href="#i-${name}"/></svg>`;

  // ================================================================ native bridge
  const Native = (() => {
    const A = window.Android;
    const cbs = new Map();
    let seq = 0;
    window.CSNative = { cb(id, data) { const f = cbs.get(id); cbs.delete(id); if (f) f(data || {}); } };
    const call = fn => new Promise(res => { const id = 'c' + (++seq); cbs.set(id, res); fn(id); });
    let info = {};
    try { info = A ? JSON.parse(A.info()) : {}; } catch (e) { info = {}; }
    function readB64(blob) {
      return new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => { const s = fr.result; res(s.slice(s.indexOf(',') + 1)); };
        fr.onerror = () => rej(fr.error);
        fr.readAsDataURL(blob);
      });
    }
    return {
      has: !!A,
      info,
      async sendFile(blob, name, mime, action) {
        const id = 'f' + (++seq) + 'x' + Date.now();
        A.fileBegin(id);
        const CH = 3 * 256 * 1024;
        for (let o = 0; o < blob.size; o += CH) A.fileChunk(id, await readB64(blob.slice(o, o + CH)));
        return call(cb => A.fileEnd(id, name, mime, action, cb));
      },
      authorize: interactive => call(cb => A.authorize(!!interactive, cb)),
      shareKept: (names, mime) => A.shareKept(JSON.stringify(names), mime),
      clearOut: () => A && A.clearOut && A.clearOut(),
      vibrate: ms => { try { A && A.vibrate(ms); } catch (e) { /* no vibrator */ } },
      keepAwake: on => A && A.keepAwake(!!on),
      setBars: (c, dark) => A && A.setBars(c, !!dark),
      openUrl: u => (A ? A.openUrl(u) : window.open(u, '_blank')),
      ready: () => A && A.ready(),
      takeIncoming: () => { try { return A ? JSON.parse(A.takeIncoming()) : []; } catch (e) { return []; } },
      clearIncoming: () => A && A.clearIncoming(),
      removeIncoming: names => A && A.removeIncoming && A.removeIncoming(JSON.stringify(names)),
      pickPdfs: () => A && A.pickPdfs && A.pickPdfs(),
      exit: () => A && A.exitApp()
    };
  })();

  // ================================================================ settings
  const DEFAULTS = { filter: 'magic', auto: true, quality: 'standard', pageSize: 'auto', margin: 0, ocrPdf: true, autoSync: true, mode: 'single' };
  let S = Object.assign({}, DEFAULTS);
  const QUAL = { standard: { orig: 2600, out: 2000, jpeg: 0.86 }, high: { orig: 3400, out: 2800, jpeg: 0.9 } };
  const q = () => QUAL[S.quality] || QUAL.standard;
  const FILTER_NAMES = { original: 'Original', magic: 'Magic Color', enhance: 'Lighten', gray: 'Grayscale', bw: 'B&W', eco: 'Ink saver' };
  let account = null;

  async function loadSettings() { S = Object.assign({}, DEFAULTS, await CSDB.kvGet('settings', {})); }
  function saveSettings() { CSDB.kvSet('settings', S); }

  // ================================================================ small UI kit
  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms || 2600);
  }
  let busyDepth = 0;
  function busy(text, frac) {
    busyDepth++;
    $('#busyText').textContent = text || 'Working…';
    $('#busyProg').style.width = frac == null ? '0' : Math.round(frac * 100) + '%';
    $('#busyProg').parentElement.style.visibility = frac == null ? 'hidden' : 'visible';
    $('#busy').classList.remove('hidden');
  }
  function busyUpdate(text, frac) {
    if (text) $('#busyText').textContent = text;
    if (frac != null) { $('#busyProg').parentElement.style.visibility = 'visible'; $('#busyProg').style.width = Math.round(frac * 100) + '%'; }
  }
  function busyEnd() { busyDepth = Math.max(0, busyDepth - 1); if (!busyDepth) $('#busy').classList.add('hidden'); }

  let sheetClose = null;
  function sheet(html, bind) {
    const wrap = $('#sheet'), box = wrap.querySelector('.sheet');
    box.innerHTML = '<div class="grab"></div>' + html;
    wrap.classList.remove('hidden');
    let done = false;
    const close = () => {
      if (done) return;
      done = true;
      wrap.classList.add('hidden');
      box.innerHTML = '';
      sheetClose = null;
      if (onClose) onClose();
    };
    let onClose = null;
    sheetClose = close;
    wrap.querySelector('.sheet-bg').onclick = close;
    const api = { el: box, close, onClose: f => { onClose = f; } };
    if (bind) bind(box, api);
    return api;
  }
  function confirmBox(title, msg, okText, danger) {
    return new Promise(res => {
      let val = false;
      const s = sheet(`<h2>${esc(title)}</h2>${msg ? `<p>${esc(msg)}</p>` : ''}
        <div class="btns"><button class="btn ghost" data-a="no">Cancel</button><button class="btn ${danger ? 'danger' : ''}" data-a="yes">${esc(okText || 'OK')}</button></div>`,
      (el, api) => {
        el.querySelector('[data-a=no]').onclick = () => api.close();
        el.querySelector('[data-a=yes]').onclick = () => { val = true; api.close(); };
      });
      s.onClose(() => res(val));
    });
  }
  function promptBox(title, value, okText) {
    return new Promise(res => {
      let val = null;
      const s = sheet(`<h2>${esc(title)}</h2><input class="field" id="pv" value="${esc(value)}" maxlength="120">
        <div class="btns"><button class="btn ghost" data-a="no">Cancel</button><button class="btn" data-a="yes">${esc(okText || 'Save')}</button></div>`,
      (el, api) => {
        const inp = el.querySelector('#pv');
        setTimeout(() => { inp.focus(); inp.select(); }, 60);
        const ok = () => { val = inp.value.trim(); api.close(); };
        inp.onkeydown = e => { if (e.key === 'Enter') ok(); };
        el.querySelector('[data-a=no]').onclick = () => api.close();
        el.querySelector('[data-a=yes]').onclick = ok;
      });
      s.onClose(() => res(val));
    });
  }

  // ================================================================ navigation
  const DARK_SCREENS = new Set(['camera', 'crop', 'edit', 'page']);
  let screen = 'home';
  const backHandlers = {};
  const showHooks = {};
  function themeBars() {
    if (DARK_SCREENS.has(screen)) { Native.setBars('#000000', false); return; }
    const dark = window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches;
    Native.setBars(dark ? '#111315' : '#f4f6f7', !dark);
  }
  function go(id) {
    if (screen === id) return;
    const prev = screen;
    $$('.screen').forEach(s => s.classList.toggle('active', s.id === id));
    screen = id;
    themeBars();
    if (prev === 'camera' && id !== 'camera') Cam.stop();
    if (showHooks[id]) showHooks[id](prev);
  }
  function handleBack() {
    if (sheetClose) { sheetClose(); return true; }
    if (!$('#busy').classList.contains('hidden')) return true;
    const h = backHandlers[screen];
    if (h) { h(); return true; }
    return false;
  }

  // ================================================================ image helpers
  function canvas(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
  function canvasBlob(c, type, quality) {
    return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Could not encode image'))), type, quality));
  }
  async function decode(blob) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (e) { /* fall through */ }
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return await createImageBitmap(img);
    } finally { URL.revokeObjectURL(url); }
  }
  function srcSize(src) {
    return { w: src.videoWidth || src.naturalWidth || src.width, h: src.videoHeight || src.naturalHeight || src.height };
  }
  /** Draw any image source, rotated clockwise by `rot` and scaled to fit `maxSide`. */
  function drawRotated(src, rot, maxSide) {
    const { w, h } = srcSize(src);
    const k = Math.min(1, maxSide / Math.max(w, h));
    const dw = Math.max(1, Math.round(w * k)), dh = Math.max(1, Math.round(h * k));
    const sw = rot % 180 ? dh : dw, sh = rot % 180 ? dw : dh;
    const c = canvas(sw, sh);
    const x = c.getContext('2d');
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    x.translate(sw / 2, sh / 2);
    x.rotate(rot * Math.PI / 180);
    x.drawImage(src, -dw / 2, -dh / 2, dw, dh);
    return c;
  }
  function imageData(src, w, h) {
    const c = canvas(w, h);
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, 0, 0, w, h);
    return x.getImageData(0, 0, w, h);
  }
  function toCanvas(img, rot) {
    const c = canvas(img.w, img.h);
    c.getContext('2d').putImageData(new ImageData(img.d, img.w, img.h), 0, 0);
    if (!rot) return c;
    return drawRotated(c, rot, Math.max(img.w, img.h));
  }
  async function thumbOf(src, w) {
    const { w: sw, h: sh } = srcSize(src);
    const k = Math.min(1, w / sw);
    const c = canvas(Math.round(sw * k), Math.round(sh * k));
    const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, 0, 0, c.width, c.height);
    return canvasBlob(c, 'image/jpeg', 0.8);
  }
  async function makeThumb(blob) {
    const b = await decode(blob);
    try { return await thumbOf(b, 360); } finally { b.close && b.close(); }
  }
  function detectOn(src, side) {
    const { w, h } = srcSize(src);
    const k = side / Math.max(w, h);
    const sw = Math.round(w * k), sh = Math.round(h * k);
    const r = E.detect(imageData(src, sw, sh), side <= 360 ? { maxLines: 12 } : {});
    return r ? { quad: r.quad.map(p => [p[0] / k, p[1] / k]), score: r.score } : null;
  }
  function quadSpan(qd) {
    let m = 0;
    for (let i = 0; i < 4; i++) m = Math.max(m, Math.hypot(qd[(i + 1) % 4][0] - qd[i][0], qd[(i + 1) % 4][1] - qd[i][1]));
    return m;
  }
  // ================================================================ background processing
  // Heavy image work runs in Web Workers so the screen never freezes:
  //   'ui' worker: live filter previews on the Enhance screen
  //   'bg' worker: full-quality page renders after you press Done
  // If workers aren't available the same code runs on the main thread.
  const Proc = (() => {
    let srcP = null, seq = 0;
    const W = {};
    function make(kind) {
      if (W[kind] !== undefined) return W[kind];
      W[kind] = (async () => {
        try {
          if (typeof OffscreenCanvas === 'undefined' || typeof Worker === 'undefined') throw new Error('no worker support');
          if (!srcP) srcP = fetch('engine.js').then(r => { if (!r.ok) throw new Error('engine.js ' + r.status); return r.text(); });
          const url = URL.createObjectURL(new Blob([await srcP], { type: 'text/javascript' }));
          const w = new Worker(url);
          const pending = new Map();
          w.onmessage = e => {
            const p = pending.get(e.data.id);
            if (!p) return;
            pending.delete(e.data.id);
            if (e.data.error) p.rej(new Error(e.data.error)); else p.res(e.data);
          };
          w.onerror = e => {
            if (e.preventDefault) e.preventDefault();
            const err = new Error('worker stopped');
            for (const p of pending.values()) p.rej(err);
            pending.clear();
            W[kind] = undefined; // a fresh worker is made on the next call
            w.terminate();
          };
          return { w, pending };
        } catch (e) {
          console.warn('processing on main thread:', e.message);
          return null;
        }
      })();
      return W[kind];
    }
    async function local(msg) {
      const r = await E.process(msg);
      delete r.transfer;
      return r;
    }
    async function call(kind, msg, transfer) {
      msg.id = ++seq;
      const wk = await make(kind);
      if (!wk) return local(msg);
      try {
        return await new Promise((res, rej) => { wk.pending.set(msg.id, { res, rej }); wk.w.postMessage(msg, transfer || []); });
      } catch (e) {
        if (e.message === 'worker stopped' && msg.op === 'render') return local(msg);
        throw e;
      }
    }
    return { call, warm: () => { make('ui'); make('bg'); } };
  })();

  /** Small, fast render used as the thumbnail until the full-quality page is ready. */
  async function quickThumb(item) {
    try {
      const r = await Proc.call('ui', { op: 'render', src: item.bmp || item.origBlob, ow: item.ow, oh: item.oh, quad: item.quad, rot: item.rot || 0, filter: item.filter, bright: item.bright || 0, contrast: item.contrast || 0, maxOut: 520, quality: 0.8, thumbW: 360 });
      return r.thumb;
    } catch (e) { console.warn('quick thumb', e); return null; }
  }
  function cssAdjust(it) {
    return `brightness(${1 + (it.bright || 0) / 100}) contrast(${1 + (it.contrast || 0) / 100})`;
  }

  // ================================================================ documents
  const urlCache = new Map(); // key -> objectURL
  async function blobUrl(key) {
    if (urlCache.has(key)) return urlCache.get(key);
    const b = await CSDB.getBlob(key.split('#')[0]);
    if (!b) return '';
    const u = URL.createObjectURL(b);
    urlCache.set(key, u);
    return u;
  }
  function dropUrls(pageId) {
    for (const k of Array.from(urlCache.keys())) if (k.startsWith(pageId + ':')) { URL.revokeObjectURL(urlCache.get(k)); urlCache.delete(k); }
  }
  function newDocName() {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    return `Scan ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
  }
  async function touchDoc(doc) {
    doc.modified = Math.max(Date.now(), (doc.modified || 0) + 1);
    await CSDB.putDoc(doc);
    scheduleSync();
  }
  async function liveDocs() {
    return (await CSDB.allDocs()).filter(d => !d.deleted).sort((a, b) => b.modified - a.modified);
  }
  async function deleteDoc(doc) {
    for (const p of doc.pages) { await CSDB.delPageBlobs(p.id); dropUrls(p.id); }
    doc.pages = [];
    doc.deleted = true;
    await touchDoc(doc);
  }
  function fileName(name, ext) {
    const s = (name || 'Scan').replace(/[\\/:*?"<>|#&'%]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Scan';
    return s + ext;
  }
  /** The live copy of a document: the open one if it's this id, else from storage. */
  async function docFor(id) {
    if (curDoc && curDoc.id === id) return curDoc;
    return CSDB.getDoc(id);
  }

  /** Make the page record right away (with a quick thumbnail); the full scan is rendered by Jobs. */
  async function stagePage(item, old, thumb) {
    const page = {
      id: old ? old.id : uid(), v: old ? (old.v || 1) + 1 : 1,
      quad: item.quad.map(p => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]),
      ow: item.ow, oh: item.oh, rot: item.rot || 0, filter: item.filter, bright: item.bright || 0, contrast: item.contrast || 0,
      pw: old ? old.pw : 0, ph: old ? old.ph : 0, ocr: null, pending: true
    };
    if (!old || item.rotatedOriginal) await CSDB.putBlob(page.id + ':o', item.origBlob);
    if (thumb) { await CSDB.putBlob(page.id + ':t', thumb); dropUrls(page.id); }
    return page;
  }

  // Full-quality renders, one at a time in the background worker.
  const Jobs = {
    q: [], running: false, waits: new Map(),
    add(docId, pageId) {
      this.q = this.q.filter(j => j.pageId !== pageId);
      this.q.push({ docId, pageId });
      if (!this.waits.has(pageId)) { let resolve; const p = new Promise(r => { resolve = r; }); this.waits.set(pageId, { p, resolve }); }
      this.pump();
    },
    has(pageId) { return this.waits.has(pageId); },
    wait(ids) { return Promise.all(ids.map(id => this.waits.get(id)).filter(Boolean).map(w => w.p)); },
    async pump() {
      if (this.running) return;
      this.running = true;
      while (this.q.length) {
        const { docId, pageId } = this.q.shift();
        try { await renderPageNow(docId, pageId); } catch (e) { console.error('render failed', e); toast('A page could not be processed: ' + (e.message || e), 4000); }
        if (!this.q.some(j => j.pageId === pageId)) {
          const w = this.waits.get(pageId);
          if (w) { this.waits.delete(pageId); w.resolve(); }
        }
      }
      this.running = false;
    }
  };
  async function renderPageNow(docId, pageId) {
    const doc = await docFor(docId);
    const pg = doc && !doc.deleted && doc.pages.find(p => p.id === pageId);
    if (!pg || !pg.pending) return;
    let orig = await CSDB.getBlob(pg.id + ':o');
    if (!orig) {
      // pages imported from a PDF keep the PDF page as their only image; make it the original on first edit
      orig = await CSDB.getBlob(pg.id + ':p');
      if (!orig) return;
      await CSDB.putBlob(pg.id + ':o', orig);
    }
    const v = pg.v;
    const r = await Proc.call('bg', { op: 'render', src: orig, ow: pg.ow, oh: pg.oh, quad: pg.quad, rot: pg.rot || 0, filter: pg.filter, bright: pg.bright || 0, contrast: pg.contrast || 0, maxOut: q().out, quality: q().jpeg, thumbW: 360 });
    // apply to the latest copy of the document; skip if the page was edited again meanwhile
    const cur = await docFor(docId);
    const p2 = cur && cur.pages.find(p => p.id === pageId);
    if (!p2 || p2.v !== v) return;
    await CSDB.putBlob(pageId + ':p', r.blob);
    await CSDB.putBlob(pageId + ':t', r.thumb);
    const fresh = await docFor(docId);
    const p3 = fresh && fresh.pages.find(p => p.id === pageId);
    if (!p3 || p3.v !== v) return;
    p3.pw = r.w; p3.ph = r.h;
    delete p3.pending;
    await touchDoc(fresh);
    dropUrls(pageId);
    pageReady(docId, pageId);
  }
  function pageReady(docId, pageId) {
    if (screen === 'doc' && curDoc && curDoc.id === docId) {
      const card = document.querySelector(`#pageGrid .pg[data-id="${pageId}"]`);
      const pg = curDoc.pages.find(p => p.id === pageId);
      if (card && pg) {
        card.classList.remove('pending');
        const im = card.querySelector('img');
        blobUrl(`${pageId}:t#${pg.v}`).then(u => { if (u) im.src = u; });
      }
    } else if (screen === 'home') renderHome();
    if (screen === 'page' && curDoc && curDoc.id === docId && curDoc.pages[Viewer.idx] && curDoc.pages[Viewer.idx].id === pageId) Viewer.show(Viewer.idx);
  }
  /** Make sure the page's full-quality scan exists (waits for a background render if one is running). */
  async function ensureProcessed(doc, page) {
    const sync = () => docFor(doc.id).then(d => {
      const fp = d && d.pages.find(p => p.id === page.id);
      if (fp && fp !== page) { page.pw = fp.pw; page.ph = fp.ph; page.v = fp.v; if (fp.pending) page.pending = true; else delete page.pending; }
      return { d, fp };
    });
    if (page.pending && !Jobs.has(page.id)) Jobs.add(doc.id, page.id);
    if (Jobs.has(page.id)) { await Jobs.wait([page.id]); await sync(); }
    if (!page.pending && await CSDB.hasBlob(page.id + ':p')) return true;
    // scan missing (e.g. arrived by sync without it) or a failed render: queue it now
    const { d, fp } = await sync();
    if (!fp || !(await CSDB.hasBlob(page.id + ':o'))) return false;
    if (!fp.pending) { fp.pending = true; await CSDB.putDoc(d); }
    Jobs.add(doc.id, page.id);
    await Jobs.wait([page.id]);
    await sync();
    return !page.pending && await CSDB.hasBlob(page.id + ':p');
  }

  // ================================================================ HOME
  let homeQuery = '';
  async function renderHome() {
    const docs = await liveDocs();
    const list = $('#docList');
    const qy = homeQuery.trim().toLowerCase();
    const rows = [];
    for (const d of docs) {
      let snip = '';
      if (qy) {
        const inName = d.name.toLowerCase().includes(qy);
        let hit = null;
        for (const p of d.pages) {
          const t = p.ocr && p.ocr.text;
          if (t) { const i = t.toLowerCase().indexOf(qy); if (i >= 0) { hit = { t, i }; break; } }
        }
        if (!inName && !hit) continue;
        if (hit) {
          const a = Math.max(0, hit.i - 24), b = Math.min(hit.t.length, hit.i + qy.length + 40);
          snip = (a ? '…' : '') + esc(hit.t.slice(a, hit.i)) + '<mark>' + esc(hit.t.slice(hit.i, hit.i + qy.length)) + '</mark>' + esc(hit.t.slice(hit.i + qy.length, b));
        }
      }
      rows.push({ d, snip });
    }
    list.innerHTML = rows.map(({ d, snip }) => `
      <div class="doc-item" data-id="${d.id}">
        <div class="doc-thumb" data-thumb="${d.pages[0] ? d.pages[0].id + ':t#' + d.pages[0].v : ''}"></div>
        <div class="doc-info">
          <div class="doc-name">${esc(d.name)}</div>
          <div class="doc-sub">${fmtDate(d.modified)} · ${d.pages.length} page${d.pages.length === 1 ? '' : 's'}</div>
          ${snip ? `<div class="doc-snip">${snip.replace(/\s+/g, ' ')}</div>` : ''}
        </div>
        <button class="icon-btn" data-more="${d.id}" aria-label="Options">${icon('more')}</button>
      </div>`).join('');
    $('#emptyState').classList.toggle('hidden', docs.length > 0);
    for (const el of list.querySelectorAll('[data-thumb]')) {
      const k = el.dataset.thumb;
      if (k) blobUrl(k).then(u => { if (u) el.style.backgroundImage = `url("${u}")`; });
    }
  }
  function fmtDate(ts) {
    const d = new Date(ts), now = new Date();
    const p = n => String(n).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return `Today ${p(d.getHours())}:${p(d.getMinutes())}`;
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
  }
  async function docMenu(doc) {
    sheet(`<h2>${esc(doc.name)}</h2>
      <button class="opt" data-a="open">${icon('pdf')}<div>Open</div></button>
      <button class="opt" data-a="share">${icon('share')}<div>Share PDF</div></button>
      <button class="opt" data-a="rename">${icon('pencil')}<div>Rename</div></button>
      <button class="opt danger" data-a="del">${icon('trash')}<div>Delete</div></button>`,
    (el, api) => {
      el.querySelector('[data-a=open]').onclick = () => { api.close(); openDoc(doc.id); };
      el.querySelector('[data-a=share]').onclick = () => { api.close(); exportPdf(doc, 'share'); };
      el.querySelector('[data-a=rename]').onclick = async () => { api.close(); await renameDoc(doc); renderHome(); };
      el.querySelector('[data-a=del]').onclick = async () => {
        api.close();
        if (await confirmBox('Delete document?', `"${doc.name}" will be deleted${account ? ' from all your synced devices' : ''}.`, 'Delete', true)) {
          await deleteDoc(doc);
          renderHome();
          toast('Deleted');
        }
      };
    });
  }
  async function renameDoc(doc) {
    const name = await promptBox('Rename', doc.name);
    if (name && name !== doc.name) { doc.name = name; await touchDoc(doc); return true; }
    return false;
  }

  // ================================================================ CAPTURE FLOW
  // flow.target: doc id to add pages to (null = new document)
  const flow = { target: null, returnTo: 'home', captures: [] };

  function startCapture(target, returnTo) {
    flow.target = target || null;
    flow.returnTo = returnTo || 'home';
    flow.captures = [];
    go('camera');
  }
  function pickImages(target, returnTo) {
    flow.target = target || null;
    flow.returnTo = returnTo || 'home';
    flow.captures = [];
    const inp = $('#filePick');
    inp.value = '';
    inp.click();
  }

  /** Make the stored original: upright, max size, JPEG. Returns capture item. */
  async function makeCapture(src, rot) {
    const c = drawRotated(src, rot || 0, q().orig);
    const blob = await canvasBlob(c, 'image/jpeg', 0.9);
    const bmp = await createImageBitmap(c);
    const det = detectOn(c, 640);
    const quad = det ? det.quad : E.defaultQuad(c.width, c.height, 0.02);
    return { origBlob: blob, bmp, ow: c.width, oh: c.height, quad, auto: !!det, rot: 0, filter: S.filter, bright: 0, contrast: 0 };
  }

  async function importFiles(files) {
    if (!files.length) return;
    const caps = [];
    busy(files.length > 1 ? `Reading ${files.length} photos…` : 'Reading photo…', files.length > 1 ? 0 : null);
    try {
      for (let i = 0; i < files.length; i++) {
        try {
          const bmp = await decode(files[i]);
          caps.push(await makeCapture(bmp, 0));
          bmp.close && bmp.close();
        } catch (e) {
          toast(`Couldn't read ${files[i].name || 'a photo'}`);
        }
        if (files.length > 1) busyUpdate(null, (i + 1) / files.length);
        await nextFrame();
      }
    } finally { busyEnd(); }
    if (!caps.length) return;
    if (caps.length === 1) {
      flow.captures = caps;
      openCrop(caps[0], { mode: 'new' });
    } else {
      await saveCaptures(caps);
    }
  }

  /** Add captures with their detected borders and the default filter, then open the doc.
   *  Pages appear at once; full-quality scans are finished in the background. */
  async function saveCaptures(caps) {
    busy(`Adding ${caps.length} page${caps.length > 1 ? 's' : ''}…`, 0);
    let doc = null;
    try {
      doc = flow.target ? await docFor(flow.target) : null;
      if (!doc || doc.deleted) doc = { id: uid(), name: newDocName(), created: Date.now(), modified: Date.now(), pages: [] };
      const added = [];
      for (let i = 0; i < caps.length; i++) {
        const thumb = await quickThumb(caps[i]);
        const page = await stagePage(caps[i], null, thumb);
        doc.pages.push(page);
        added.push(page.id);
        caps[i].bmp.close && caps[i].bmp.close();
        busyUpdate(null, (i + 1) / caps.length);
      }
      await touchDoc(doc);
      added.forEach(id => Jobs.add(doc.id, id));
    } catch (e) {
      console.error(e);
      toast('Could not add pages: ' + (e.message || e));
    } finally { busyEnd(); }
    flow.captures = [];
    if (doc) openDoc(doc.id, true);
  }

  // ---------------------------------------------------------------- camera
  const Cam = {
    stream: null, track: null, ic: null, timer: 0, raf: 0, busy: false, seq: 0, work: null,
    cur: null, shown: null, last: null, stable: 0, stableSince: 0, miss: 0, torch: false,
    small: null,
    async open() {
      $('#camError').classList.add('hidden');
      this.updateBatch();
      $$('.mode').forEach(b => b.classList.toggle('active', b.dataset.mode === S.mode));
      $('#camAuto').classList.toggle('on', S.auto);
      $('#camHint').textContent = 'Starting camera…';
      if (this.stream) return;
      const my = ++this.seq;
      Native.keepAwake(true);
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Camera API not available');
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1920 }, aspectRatio: { ideal: 4 / 3 } }
        });
        if (my !== this.seq || screen !== 'camera') { stream.getTracks().forEach(t => t.stop()); return; }
        this.stream = stream;
        this.track = this.stream.getVideoTracks()[0];
        const caps = (this.track.getCapabilities && this.track.getCapabilities()) || {};
        if (caps.focusMode && caps.focusMode.includes('continuous')) this.track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
        $('#camTorch').classList.toggle('hidden', !caps.torch);
        this.ic = (window.ImageCapture && !window.__noImageCapture) ? new ImageCapture(this.track) : null;
        const v = $('#video');
        v.srcObject = this.stream;
        await v.play().catch(() => {});
        $('#camHint').textContent = 'Looking for a document…';
        this.cur = this.shown = this.last = null;
        this.stable = 0;
        this.loop();
        this.draw();
      } catch (e) {
        if (my !== this.seq) return;
        console.warn('camera', e);
        $('#camErrorText').textContent = (e && e.name === 'NotAllowedError')
          ? 'Camera permission was refused. Allow it in Android Settings › Apps › CleanScan, or use the options below.'
          : 'The in-app camera could not start (' + ((e && (e.message || e.name)) || 'unknown error') + ').';
        $('#camError').classList.remove('hidden');
      }
    },
    stop() {
      this.seq++;
      clearTimeout(this.timer);
      cancelAnimationFrame(this.raf);
      if (this.stream) this.stream.getTracks().forEach(t => t.stop());
      this.stream = this.track = this.ic = null;
      this.torch = false;
      $('#camTorch').classList.remove('on');
      $('#camTorch use').setAttribute('href', '#i-flash');
      const v = $('#video');
      v.srcObject = null;
      Native.keepAwake(false);
    },
    loop() {
      clearTimeout(this.timer);
      const v = $('#video');
      if (!this.stream || screen !== 'camera') return;
      const t0 = performance.now();
      if (v.videoWidth && !this.busy) {
        const k = 320 / Math.max(v.videoWidth, v.videoHeight);
        const w = Math.round(v.videoWidth * k), h = Math.round(v.videoHeight * k);
        let det = null;
        try {
          if (!this.work || this.work.width !== w || this.work.height !== h) this.work = canvas(w, h);
          const x = this.work.getContext('2d', { willReadFrequently: true });
          x.imageSmoothingEnabled = true;
          x.imageSmoothingQuality = 'medium';
          x.drawImage(v, 0, 0, w, h);
          det = E.detect(x.getImageData(0, 0, w, h), { maxLines: 12 });
        } catch (e) { det = null; }
        const qd = det ? det.quad.map(p => [p[0] / w, p[1] / h]) : null;
        const now = performance.now();
        if (qd) {
          this.miss = 0;
          const move = this.last ? avgDist(qd, this.last) : 1;
          this.last = qd;
          if (!this.cur || avgDist(qd, this.cur) > 0.08) this.cur = qd;
          else this.cur = this.cur.map((p, i) => [p[0] * 0.5 + qd[i][0] * 0.5, p[1] * 0.5 + qd[i][1] * 0.5]);
          if (move < 0.012) { if (!this.stable) this.stableSince = now; this.stable++; } else { this.stable = 0; }
          const areaFrac = polyArea(this.cur);
          const ring = S.auto && this.stable ? Math.min(1, (now - this.stableSince) / 1500) : 0;
          setRing(ring);
          if (areaFrac < 0.12) hint('Move closer');
          else if (S.auto) hint(ring > 0 ? 'Hold steady…' : 'Document found');
          else hint('Document found — tap to capture');
          if (S.auto && ring >= 1 && areaFrac >= 0.12) { this.stable = 0; setRing(0); this.capture(); }
        } else {
          this.miss++;
          this.stable = 0;
          setRing(0);
          if (this.miss > 3) { this.cur = null; this.last = null; hint('Looking for a document…'); }
        }
      }
      const spent = performance.now() - t0;
      this.timer = setTimeout(() => this.loop(), Math.max(60, 140 - spent));
    },
    draw() {
      cancelAnimationFrame(this.raf);
      const cv = $('#camOverlay'), v = $('#video');
      const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
      if (cv.width !== Math.round(r.width * dpr)) { cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr); }
      const x = cv.getContext('2d');
      x.clearRect(0, 0, cv.width, cv.height);
      if (this.cur && v.videoWidth) {
        if (!this.shown) this.shown = this.cur.map(p => p.slice());
        else this.shown = this.shown.map((p, i) => [p[0] + (this.cur[i][0] - p[0]) * 0.35, p[1] + (this.cur[i][1] - p[1]) * 0.35]);
        const k = Math.min(cv.width / v.videoWidth, cv.height / v.videoHeight);
        const ox = (cv.width - v.videoWidth * k) / 2, oy = (cv.height - v.videoHeight * k) / 2;
        const pts = this.shown.map(p => [ox + p[0] * v.videoWidth * k, oy + p[1] * v.videoHeight * k]);
        x.beginPath();
        pts.forEach((p, i) => (i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1])));
        x.closePath();
        x.fillStyle = 'rgba(18,162,124,0.22)';
        x.fill();
        x.lineWidth = 3 * dpr;
        x.strokeStyle = '#2fc79a';
        x.lineJoin = 'round';
        x.stroke();
        x.fillStyle = '#fff';
        for (const p of pts) { x.beginPath(); x.arc(p[0], p[1], 5 * dpr, 0, Math.PI * 2); x.fill(); }
      } else this.shown = null;
      if (this.stream) this.raf = requestAnimationFrame(() => this.draw());
    },
    async capture() {
      if (this.busy || !this.stream) return;
      const v = $('#video');
      if (!v.videoWidth) return;
      this.busy = true;
      $('#shutter').classList.add('busy');
      const fl = $('#camFlash');
      fl.classList.add('on');
      setTimeout(() => fl.classList.remove('on'), 60);
      Native.vibrate(25);
      try {
        const ref = signature(v, 0, v.videoWidth / v.videoHeight);
        let src = null, rot = 0;
        if (this.ic) {
          try {
            const photo = await Promise.race([this.ic.takePhoto(), sleep(4000).then(() => { throw new Error('timeout'); })]);
            const bmp = await decode(photo);
            const { w, h } = srcSize(bmp);
            if (Math.max(w, h) >= Math.max(v.videoWidth, v.videoHeight)) {
              rot = bestRotation(bmp, ref, v.videoWidth / v.videoHeight);
              src = bmp;
            } else bmp.close && bmp.close();
          } catch (e) { console.warn('takePhoto failed, using video frame', e); this.ic = null; }
        }
        if (!src) src = drawRotated(v, 0, 4096);
        const cap = await makeCapture(src, rot);
        src.close && src.close();
        if (S.mode === 'batch') {
          flow.captures.push(cap);
          cap.thumbUrl = URL.createObjectURL(await thumbOf(cap.bmp, 160));
          this.updateBatch();
          toast(`Page ${flow.captures.length} captured`, 1200);
        } else {
          flow.captures = [cap];
          this.stop();
          openCrop(cap, { mode: 'new' });
        }
      } catch (e) {
        console.error(e);
        toast('Capture failed: ' + (e.message || e));
      } finally {
        this.busy = false;
        $('#shutter').classList.remove('busy');
      }
    },
    updateBatch() {
      const n = flow.captures.length, b = $('#camDone');
      b.classList.toggle('show', n > 0);
      b.querySelector('b').textContent = n;
      if (n) b.querySelector('img').src = flow.captures[n - 1].thumbUrl || '';
    },
    async setTorch(on) {
      if (!this.track) return;
      try {
        await this.track.applyConstraints({ advanced: [{ torch: on }] });
        this.torch = on;
        $('#camTorch').classList.toggle('on', on);
        $('#camTorch use').setAttribute('href', on ? '#i-flash-on' : '#i-flash');
      } catch (e) { toast('Torch not available'); }
    }
  };
  function hint(t) { const h = $('#camHint'); if (h.textContent !== t) h.textContent = t; }
  function setRing(f) { $('#shutter .prog').style.strokeDashoffset = String(226.2 * (1 - f)); }
  function avgDist(a, b) { let s = 0; for (let i = 0; i < 4; i++) s += Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]); return s / 4; }
  function polyArea(qd) { let s = 0; for (let i = 0; i < 4; i++) { const a = qd[i], b = qd[(i + 1) % 4]; s += a[0] * b[1] - b[0] * a[1]; } return Math.abs(s) / 2; }

  // Tiny grey signature of an image (center-cropped to `aspect`), for matching photo orientation to the preview.
  function signature(src, rot, aspect) {
    const c = drawRotated(src, rot, 160);
    let sw = c.width, sh = c.height;
    if (sw / sh > aspect) sw = sh * aspect; else sh = sw / aspect;
    const t = canvas(24, 24), x = t.getContext('2d', { willReadFrequently: true });
    x.drawImage(c, (c.width - sw) / 2, (c.height - sh) / 2, sw, sh, 0, 0, 24, 24);
    const d = x.getImageData(0, 0, 24, 24).data, g = new Float32Array(576);
    let m = 0;
    for (let i = 0; i < 576; i++) { g[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11; m += g[i]; }
    m /= 576;
    let n = 0;
    for (let i = 0; i < 576; i++) { g[i] -= m; n += g[i] * g[i]; }
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < 576; i++) g[i] /= n;
    return g;
  }
  function bestRotation(bmp, ref, aspect) {
    let best = 0, bs = -2;
    for (const r of [0, 90, 270, 180]) {
      const g = signature(bmp, r, aspect);
      let s = 0;
      for (let i = 0; i < 576; i++) s += g[i] * ref[i];
      if (s > bs + 0.02) { bs = s; best = r; }
    }
    return best;
  }

  // ---------------------------------------------------------------- crop
  const Crop = {
    item: null, opts: null, scale: 1, ox: 0, oy: 0, pts: null, drag: null,
    open(item, opts) {
      this.item = item;
      this.opts = opts;
      this.pts = item.quad.map(p => p.slice());
      $('#cropCount').textContent = opts.label || '';
      $('#cropOk span').textContent = opts.mode === 'recrop' ? 'Save' : 'Next';
      go('crop');
      requestAnimationFrame(() => this.layout());
    },
    layout() {
      const st = $('#cropStage');
      const W = st.clientWidth, H = st.clientHeight, dpr = window.devicePixelRatio || 1;
      const it = this.item;
      const pad = 26;
      this.scale = Math.min((W - pad * 2) / it.ow, (H - pad * 2) / it.oh);
      this.ox = (W - it.ow * this.scale) / 2;
      this.oy = (H - it.oh * this.scale) / 2;
      const cv = $('#cropCanvas');
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      cv.style.width = W + 'px'; cv.style.height = H + 'px';
      const x = cv.getContext('2d');
      x.imageSmoothingQuality = 'high';
      x.fillStyle = '#000';
      x.fillRect(0, 0, cv.width, cv.height);
      x.drawImage(it.bmp, this.ox * dpr, this.oy * dpr, it.ow * this.scale * dpr, it.oh * this.scale * dpr);
      const svg = $('#cropSvg');
      svg.setAttribute('width', W); svg.setAttribute('height', H);
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      this.render();
    },
    toScreen(p) { return [this.ox + p[0] * this.scale, this.oy + p[1] * this.scale]; },
    render() {
      const s = this.pts.map(p => this.toScreen(p));
      const valid = E.isConvex(this.pts) && polyArea(this.pts.map(p => [p[0] / this.item.ow, p[1] / this.item.oh])) > 0.01;
      let h = `<polygon class="${valid ? '' : 'bad'}" points="${s.map(p => p.join(',')).join(' ')}"/>`;
      for (let i = 0; i < 4; i++) {
        const a = s[i], b = s[(i + 1) % 4];
        const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI;
        h += `<g transform="translate(${mx},${my}) rotate(${ang})"><rect class="m" x="-13" y="-5" width="26" height="10" rx="5"/><circle class="hit" r="24" data-m="${i}"/></g>`;
      }
      for (let i = 0; i < 4; i++) h += `<circle class="h" cx="${s[i][0]}" cy="${s[i][1]}" r="11"/><circle class="hit" cx="${s[i][0]}" cy="${s[i][1]}" r="28" data-c="${i}"/>`;
      $('#cropSvg').innerHTML = h;
      $('#cropOk').disabled = !valid;
    },
    down(e) {
      const t = e.target;
      const st = $('#cropStage').getBoundingClientRect();
      const px = e.clientX - st.left, py = e.clientY - st.top;
      let drag = null;
      if (t.dataset && t.dataset.c != null) drag = { type: 'c', i: +t.dataset.c };
      else if (t.dataset && t.dataset.m != null) drag = { type: 'm', i: +t.dataset.m };
      else {
        // nearest corner within reach
        let bi = -1, bd = 48;
        this.pts.forEach((p, i) => { const s = this.toScreen(p); const d = Math.hypot(s[0] - px, s[1] - py); if (d < bd) { bd = d; bi = i; } });
        if (bi >= 0) drag = { type: 'c', i: bi };
      }
      if (!drag) return;
      drag.sx = px; drag.sy = py; drag.start = this.pts.map(p => p.slice());
      this.drag = drag;
      $('#cropStage').setPointerCapture(e.pointerId);
      this.loupe(px, py);
    },
    move(e) {
      if (!this.drag) return;
      const st = $('#cropStage').getBoundingClientRect();
      const px = e.clientX - st.left, py = e.clientY - st.top;
      const d = this.drag, it = this.item;
      const dx = (px - d.sx) / this.scale, dy = (py - d.sy) / this.scale;
      const clamp = p => [Math.max(0, Math.min(it.ow, p[0])), Math.max(0, Math.min(it.oh, p[1]))];
      if (d.type === 'c') {
        this.pts[d.i] = clamp([d.start[d.i][0] + dx, d.start[d.i][1] + dy]);
      } else {
        const a = d.start[d.i], b = d.start[(d.i + 1) % 4];
        const ex = b[0] - a[0], ey = b[1] - a[1], L = Math.hypot(ex, ey) || 1;
        const nx = -ey / L, ny = ex / L, k = dx * nx + dy * ny;
        this.pts[d.i] = clamp([a[0] + nx * k, a[1] + ny * k]);
        this.pts[(d.i + 1) % 4] = clamp([b[0] + nx * k, b[1] + ny * k]);
      }
      this.render();
      const focus = d.type === 'c' ? this.toScreen(this.pts[d.i]) : [px, py];
      this.loupe(focus[0], focus[1]);
    },
    up() {
      this.drag = null;
      $('#loupe').classList.add('hidden');
    },
    loupe(sx, sy) {
      const L = $('#loupe'), it = this.item;
      L.classList.remove('hidden');
      const W = $('#cropStage').clientWidth;
      L.style.left = (sx < W / 2 && sy < 170 ? W - 132 : 12) + 'px';
      const x = L.getContext('2d');
      const ix = (sx - this.ox) / this.scale, iy = (sy - this.oy) / this.scale;
      const span = 64 / this.scale;
      x.fillStyle = '#000';
      x.fillRect(0, 0, 240, 240);
      x.drawImage(it.bmp, ix - span / 2, iy - span / 2, span, span, 0, 0, 240, 240);
      const k = 240 / span;
      x.strokeStyle = '#2fc79a';
      x.lineWidth = 3;
      x.beginPath();
      this.pts.forEach((p, i) => { const X = (p[0] - ix) * k + 120, Y = (p[1] - iy) * k + 120; i ? x.lineTo(X, Y) : x.moveTo(X, Y); });
      x.closePath();
      x.stroke();
      x.strokeStyle = 'rgba(255,255,255,.9)';
      x.lineWidth = 2;
      x.beginPath(); x.moveTo(120, 100); x.lineTo(120, 140); x.moveTo(100, 120); x.lineTo(140, 120); x.stroke();
    }
  };
  function openCrop(item, opts) { Crop.open(item, opts); }

  // ---------------------------------------------------------------- edit (filters)
  // The straightened preview is made once (in the 'ui' worker); each filter is then computed
  // once and cached, so switching filters is instant. Rotation and brightness/contrast are
  // shown live with CSS and applied for real when the page is saved.
  const Edit = {
    item: null, opts: null, key: 0, size: null, cache: new Map(), inflight: new Map(), want: null,
    async open(item, opts) {
      this.item = item;
      this.opts = opts;
      const key = ++this.key;
      this.cache.clear();
      this.inflight.clear();
      this.size = null;
      this.want = item.filter;
      $('#editCount').textContent = opts.label || '';
      $('#applyAllRow').classList.toggle('hidden', !(opts.mode === 'page' && opts.pageCount > 1));
      $('#applyAll').checked = false;
      $('#adjBright').value = item.bright || 0;
      $('#adjContrast').value = item.contrast || 0;
      $('#adjustPanel').classList.add('hidden');
      $('#editCanvas').classList.add('hidden');
      $('#filterRow').innerHTML = Object.keys(FILTER_NAMES).map(f => `<button class="fchip ${f === item.filter ? 'active' : ''}" data-f="${f}"><canvas width="1" height="1"></canvas><span>${FILTER_NAMES[f]}</span></button>`).join('');
      go('edit');
      $('#editSpin').classList.remove('hidden');
      const st = $('.edit-stage'), dpr = window.devicePixelRatio || 1;
      const max = Math.max(900, Math.min(1400, Math.round(Math.max(st.clientWidth, st.clientHeight) * dpr)));
      try {
        const r = await Proc.call('ui', { op: 'prepare', key, src: item.bmp, ow: item.ow, oh: item.oh, quad: item.quad, max, mini: 200 });
        if (key !== this.key) return;
        this.size = { w: r.w, h: r.h };
        await this.request(this.want);
        this.chips(key);
        // compute the other filters in the background so taps are instant
        for (const f of Object.keys(FILTER_NAMES)) { if (key !== this.key) return; await this.request(f); }
      } catch (e) {
        if (key !== this.key) return;
        console.error(e);
        $('#editSpin').classList.add('hidden');
        toast('Preview failed: ' + (e.message || e), 4000);
      }
    },
    async request(f) {
      const key = this.key;
      if (!this.cache.has(f)) {
        let p = this.inflight.get(f);
        if (!p) {
          p = Proc.call('ui', { op: 'preview', key, filter: f }).then(r => {
            if (r.key === this.key) this.cache.set(f, new ImageData(new Uint8ClampedArray(r.buf), r.w, r.h));
          }).finally(() => { if (key === this.key) this.inflight.delete(f); });
          this.inflight.set(f, p);
        }
        await p;
      }
      if (key === this.key && this.want === f) this.show();
    },
    async chips(key) {
      try {
        const r = await Proc.call('ui', { op: 'chips', key, filters: Object.keys(FILTER_NAMES) });
        if (key !== this.key) return;
        for (const c of r.chips) {
          const el = document.querySelector(`#filterRow [data-f="${c.f}"] canvas`);
          if (!el) continue;
          el.width = c.w; el.height = c.h;
          el.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(c.buf), c.w, c.h), 0, 0);
        }
      } catch (e) { console.warn('chips', e); }
    },
    show() {
      const img = this.cache.get(this.want);
      if (!img) return;
      const cv = $('#editCanvas');
      if (cv.width !== img.width || cv.height !== img.height) { cv.width = img.width; cv.height = img.height; }
      cv.getContext('2d').putImageData(img, 0, 0);
      cv.classList.remove('hidden');
      this.layout();
      $('#editSpin').classList.add('hidden');
      window.__previewShown = (window.__previewShown || 0) + 1;
    },
    layout() {
      if (!this.size || screen !== 'edit') return;
      const cv = $('#editCanvas'), st = $('.edit-stage');
      const SW = st.clientWidth, SH = st.clientHeight, pad = 12;
      const rot = this.item.rot || 0;
      const bw = rot % 180 ? this.size.h : this.size.w, bh = rot % 180 ? this.size.w : this.size.h;
      const k = Math.min((SW - pad * 2) / bw, (SH - pad * 2) / bh);
      const w = this.size.w * k, h = this.size.h * k;
      cv.style.width = w + 'px';
      cv.style.height = h + 'px';
      cv.style.left = (SW - w) / 2 + 'px';
      cv.style.top = (SH - h) / 2 + 'px';
      cv.style.transform = rot ? `rotate(${rot}deg)` : '';
      cv.style.filter = cssAdjust(this.item) + ' drop-shadow(0 6px 18px rgba(0,0,0,.6))';
    },
    setFilter(f) {
      this.item.filter = f;
      this.want = f;
      $$('.fchip').forEach(b => b.classList.toggle('active', b.dataset.f === f));
      if (this.cache.has(f)) this.show();
      else { $('#editSpin').classList.remove('hidden'); this.request(f).catch(e => toast(e.message || String(e))); }
    },
    rotate(d) {
      this.item.rot = ((this.item.rot || 0) + d + 360) % 360;
      this.layout();
    }
  };

  /** Thumbnail straight from what's on screen (rotation and adjustments included). */
  function previewThumb(item) {
    const src = $('#editCanvas');
    const rot = item.rot || 0;
    const k = 360 / (rot % 180 ? src.height : src.width);
    const w = Math.max(1, Math.round(src.width * k)), h = Math.max(1, Math.round(src.height * k));
    const c = canvas(rot % 180 ? h : w, rot % 180 ? w : h);
    const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.filter = cssAdjust(item);
    x.translate(c.width / 2, c.height / 2);
    x.rotate(rot * Math.PI / 180);
    x.drawImage(src, -w / 2, -h / 2, w, h);
    return canvasBlob(c, 'image/jpeg', 0.8);
  }

  async function finishEdit() {
    const it = Edit.item, opts = Edit.opts;
    busy('Saving page…');
    try {
      const thumb = Edit.cache.has(it.filter) ? await previewThumb(it) : await quickThumb(it);
      if (opts.mode === 'page') {
        const doc = await docFor(opts.docId);
        const idx = doc.pages.findIndex(p => p.id === opts.pageId);
        if (idx < 0) throw new Error('Page not found');
        doc.pages[idx] = await stagePage(it, doc.pages[idx], thumb);
        const ids = [doc.pages[idx].id];
        if ($('#applyAll').checked) {
          for (let i = 0; i < doc.pages.length; i++) {
            const p = doc.pages[i];
            if (i === idx || p.filter === it.filter) continue;
            doc.pages[i] = Object.assign({}, p, { filter: it.filter, v: (p.v || 1) + 1, ocr: null, pending: true });
            ids.push(p.id);
          }
          S.filter = it.filter;
          saveSettings();
        }
        await touchDoc(doc);
        ids.forEach(id => Jobs.add(doc.id, id));
        busyEnd();
        Viewer.reload(doc, idx);
        go('page');
      } else {
        let doc = flow.target ? await docFor(flow.target) : null;
        if (!doc || doc.deleted) doc = { id: uid(), name: newDocName(), created: Date.now(), modified: Date.now(), pages: [] };
        const page = await stagePage(it, null, thumb);
        doc.pages.push(page);
        await touchDoc(doc);
        Jobs.add(doc.id, page.id);
        if (it.filter !== S.filter) { S.filter = it.filter; saveSettings(); }
        flow.captures = [];
        busyEnd();
        openDoc(doc.id, true);
      }
    } catch (e) {
      busyEnd();
      console.error(e);
      toast('Could not save: ' + (e.message || e));
    }
  }

  // ================================================================ DOCUMENT SCREEN
  let curDoc = null;
  async function openDoc(id, replaceHistory) {
    curDoc = await CSDB.getDoc(id);
    if (!curDoc || curDoc.deleted) { go('home'); renderHome(); return; }
    await renderDoc();
    go('doc');
    void replaceHistory;
  }
  async function renderDoc() {
    const d = curDoc;
    $('#docTitle span').textContent = d.name;
    $('#docMeta').textContent = `${d.pages.length} page${d.pages.length === 1 ? '' : 's'} · ${fmtDate(d.modified)}`;
    const g = $('#pageGrid');
    g.innerHTML = d.pages.map((p, i) => `<div class="pg${p.pending ? ' pending' : ''}" data-id="${p.id}"><img alt="" data-k="${p.id}:t#${p.v}"><span class="num">${i + 1}</span></div>`).join('') +
      `<button class="pg add" id="pgAdd" aria-label="Add page">${icon('plus')}</button>`;
    for (const im of g.querySelectorAll('img[data-k]')) blobUrl(im.dataset.k).then(u => { if (u) im.src = u; });
    $('#pgAdd').onclick = () => startCapture(curDoc.id, 'doc');
  }

  // long-press drag to reorder pages
  function setupReorder() {
    const g = $('#pageGrid');
    let press = null, drag = null, scrollTimer = 0;
    g.addEventListener('touchmove', e => { if (drag) e.preventDefault(); }, { passive: false });
    g.addEventListener('pointerdown', e => {
      const card = e.target.closest('.pg:not(.add)');
      if (!card) return;
      press = { card, x: e.clientX, y: e.clientY, pid: e.pointerId };
      press.t = setTimeout(() => {
        if (!press) return;
        const r = card.getBoundingClientRect();
        drag = { card, offX: press.x - r.left, offY: press.y - r.top, x: press.x, y: press.y };
        card.classList.add('lifted');
        try { g.setPointerCapture(press.pid); } catch (err) { /* ignore */ }
        Native.vibrate(20);
        scrollTimer = setInterval(() => {
          if (!drag) return;
          const gr = g.getBoundingClientRect();
          if (drag.y < gr.top + 60) g.scrollTop -= 12;
          else if (drag.y > gr.bottom - 60) g.scrollTop += 12;
          place();
        }, 30);
      }, 380);
    });
    function place() {
      const { card } = drag;
      card.style.transform = 'none';
      const others = Array.from(g.querySelectorAll('.pg:not(.add)')).filter(c => c !== card);
      for (const c of others) {
        const r = c.getBoundingClientRect();
        if (drag.x >= r.left && drag.x <= r.right && drag.y >= r.top && drag.y <= r.bottom) {
          const all = Array.from(g.querySelectorAll('.pg:not(.add)'));
          if (all.indexOf(card) < all.indexOf(c)) c.after(card); else c.before(card);
          break;
        }
      }
      const r0 = card.getBoundingClientRect();
      card.style.transform = `translate(${drag.x - drag.offX - r0.left}px, ${drag.y - drag.offY - r0.top}px) scale(1.05)`;
    }
    g.addEventListener('pointermove', e => {
      if (press && !drag && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) { clearTimeout(press.t); press = null; }
      if (drag) { drag.x = e.clientX; drag.y = e.clientY; place(); }
    });
    const end = async (e, cancelled) => {
      const wasPress = press && !drag;
      if (press) clearTimeout(press.t);
      const p = press;
      press = null;
      clearInterval(scrollTimer);
      if (drag) {
        const { card } = drag;
        drag = null;
        card.classList.remove('lifted');
        card.style.transform = '';
        const order = Array.from(g.querySelectorAll('.pg:not(.add)')).map(c => c.dataset.id);
        const before = curDoc.pages.map(x => x.id).join();
        if (order.join() !== before) {
          const map = new Map(curDoc.pages.map(x => [x.id, x]));
          curDoc.pages = order.map(id => map.get(id));
          await touchDoc(curDoc);
        }
        renderDoc();
        return;
      }
      if (wasPress && !cancelled && p) {
        const idx = curDoc.pages.findIndex(x => x.id === p.card.dataset.id);
        if (idx >= 0) openViewer(idx);
      }
    };
    g.addEventListener('pointerup', e => end(e, false));
    g.addEventListener('pointercancel', e => end(e, true));
  }

  // ================================================================ PAGE VIEWER
  const Viewer = {
    idx: 0, s: 1, tx: 0, ty: 0, pts: new Map(), g: null, lastTap: 0, url: null,
    async show(idx) {
      this.idx = Math.max(0, Math.min(curDoc.pages.length - 1, idx));
      const p = curDoc.pages[this.idx];
      $('#pageTitle').textContent = `Page ${this.idx + 1} of ${curDoc.pages.length}`;
      this.reset();
      const my = this.seq = (this.seq || 0) + 1;
      const setSrc = b => {
        if (my !== this.seq) return;
        if (this.url) URL.revokeObjectURL(this.url);
        this.url = b ? URL.createObjectURL(b) : '';
        $('#pageImg').src = this.url;
      };
      if (p.pending || Jobs.has(p.id)) setSrc(await CSDB.getBlob(p.id + ':t'));
      await ensureProcessed(curDoc, p);
      setSrc(await CSDB.getBlob(p.id + ':p'));
    },
    reload(doc, idx) { curDoc = doc; this.show(idx); },
    reset() { this.s = 1; this.tx = 0; this.ty = 0; this.apply(); },
    apply() { $('#pageImg').style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.s})`; },
    setup() {
      const st = $('#pageStage'), img = $('#pageImg');
      const base = () => ({ x: img.offsetLeft, y: img.offsetTop });
      st.addEventListener('pointerdown', e => {
        st.setPointerCapture(e.pointerId);
        this.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const sr = st.getBoundingClientRect();
        if (this.pts.size === 1) {
          this.g = { type: 'pan', x0: e.clientX, y0: e.clientY, tx0: this.tx, ty0: this.ty, t: Date.now() };
        } else if (this.pts.size === 2) {
          const [a, b] = Array.from(this.pts.values());
          const mx = (a.x + b.x) / 2 - sr.left, my = (a.y + b.y) / 2 - sr.top, bs = base();
          this.g = { type: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: this.s, lx: (mx - bs.x - this.tx) / this.s, ly: (my - bs.y - this.ty) / this.s };
        }
      });
      st.addEventListener('pointermove', e => {
        if (!this.pts.has(e.pointerId) || !this.g) return;
        this.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const sr = st.getBoundingClientRect();
        if (this.g.type === 'pinch' && this.pts.size >= 2) {
          const [a, b] = Array.from(this.pts.values());
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          this.s = Math.max(1, Math.min(6, this.g.s0 * d / this.g.d0));
          const mx = (a.x + b.x) / 2 - sr.left, my = (a.y + b.y) / 2 - sr.top, bs = base();
          this.tx = mx - bs.x - this.g.lx * this.s;
          this.ty = my - bs.y - this.g.ly * this.s;
          this.apply();
        } else if (this.g.type === 'pan' && this.s > 1) {
          this.tx = this.g.tx0 + e.clientX - this.g.x0;
          this.ty = this.g.ty0 + e.clientY - this.g.y0;
          this.apply();
        }
      });
      const up = e => {
        const g = this.g;
        this.pts.delete(e.pointerId);
        if (this.pts.size === 0) {
          if (g && g.type === 'pan') {
            const dx = e.clientX - g.x0, dy = e.clientY - g.y0, dt = Date.now() - g.t;
            if (this.s <= 1.01 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 600) {
              this.show(this.idx + (dx < 0 ? 1 : -1));
            } else if (Math.hypot(dx, dy) < 8 && dt < 300) {
              const now = Date.now();
              if (now - this.lastTap < 300) {
                if (this.s > 1) this.reset();
                else {
                  const sr = st.getBoundingClientRect(), bs = base();
                  const mx = e.clientX - sr.left, my = e.clientY - sr.top;
                  const lx = (mx - bs.x - this.tx) / this.s, ly = (my - bs.y - this.ty) / this.s;
                  this.s = 2.5; this.tx = mx - bs.x - lx * this.s; this.ty = my - bs.y - ly * this.s; this.apply();
                }
                this.lastTap = 0;
              } else this.lastTap = now;
            }
          }
          if (this.s <= 1.01) this.reset();
          this.g = null;
        } else if (this.pts.size === 1) {
          const [p] = Array.from(this.pts.values());
          this.g = { type: 'pan', x0: p.x, y0: p.y, tx0: this.tx, ty0: this.ty, t: Date.now() };
        }
      };
      st.addEventListener('pointerup', up);
      st.addEventListener('pointercancel', up);
    }
  };
  function openViewer(idx) { Viewer.show(idx); go('page'); }

  async function pageItem(page) {
    const orig = (await CSDB.getBlob(page.id + ':o')) || (await CSDB.getBlob(page.id + ':p'));
    if (!orig) throw new Error('The original photo for this page is not on this device yet.');
    const bmp = await decode(orig);
    return { bmp, ow: bmp.width, oh: bmp.height, quad: page.quad.map(p => p.slice()), rot: page.rot || 0, filter: page.filter, bright: page.bright || 0, contrast: page.contrast || 0, origBlob: orig };
  }
  async function editPage(kind) {
    const p = curDoc.pages[Viewer.idx];
    try {
      const it = await pageItem(p);
      const opts = { mode: kind === 'crop' ? 'recrop' : 'page', docId: curDoc.id, pageId: p.id, pageCount: curDoc.pages.length, label: `${Viewer.idx + 1}/${curDoc.pages.length}` };
      if (kind === 'crop') openCrop(it, opts);
      else Edit.open(it, Object.assign(opts, { mode: 'page' }));
    } catch (e) { toast(e.message || String(e)); }
  }
  async function rotatePage() {
    const p = curDoc.pages[Viewer.idx];
    try {
      // turn the current thumbnail for an instant preview; the full scan follows
      let thumb = null;
      const tb = await CSDB.getBlob(p.id + ':t');
      if (tb) { const bm = await decode(tb); thumb = await canvasBlob(drawRotated(bm, 90, 400), 'image/jpeg', 0.8); bm.close && bm.close(); }
      const np = Object.assign({}, p, { rot: ((p.rot || 0) + 90) % 360, v: (p.v || 1) + 1, ocr: null, pending: true, pw: p.ph, ph: p.pw });
      if (thumb) { await CSDB.putBlob(p.id + ':t', thumb); dropUrls(p.id); }
      curDoc.pages[Viewer.idx] = np;
      await touchDoc(curDoc);
      Jobs.add(curDoc.id, np.id);
    } catch (e) { toast(e.message || String(e)); }
    Viewer.show(Viewer.idx);
  }
  async function deletePage() {
    if (!(await confirmBox('Delete this page?', null, 'Delete', true))) return;
    const p = curDoc.pages[Viewer.idx];
    curDoc.pages.splice(Viewer.idx, 1);
    await CSDB.delPageBlobs(p.id);
    dropUrls(p.id);
    if (!curDoc.pages.length) {
      await deleteDoc(curDoc);
      go('home');
      renderHome();
      toast('Document deleted');
      return;
    }
    await touchDoc(curDoc);
    Viewer.show(Math.min(Viewer.idx, curDoc.pages.length - 1));
  }

  // ================================================================ OCR
  async function ocrPage(doc, page) {
    if (page.ocr) return page.ocr;
    if (!Native.has) throw new Error('Text recognition is available in the Android app.');
    await ensureProcessed(doc, page);
    const b = await CSDB.getBlob(page.id + ':p');
    const r = await Native.sendFile(b, 'ocr.jpg', 'image/jpeg', 'ocr');
    if (!r.ok) throw new Error(r.error || 'Text recognition failed');
    page.ocr = { w: r.w, h: r.h, text: r.text || '', lines: (r.lines || []).map(l => ({ t: l.t, x: l.x, y: l.y, w: l.w, h: l.h, b: l.b })) };
    return page.ocr;
  }
  async function ocrDoc(doc, pages, label) {
    const todo = pages.filter(p => !p.ocr);
    if (!todo.length) return true;
    busy(label || 'Recognising text…', 0);
    try {
      for (let i = 0; i < todo.length; i++) {
        busyUpdate(`${label || 'Recognising text'} (page ${pages.indexOf(todo[i]) + 1})…`, i / todo.length);
        await ocrPage(doc, todo[i]);
      }
      await touchDoc(doc);
      return true;
    } catch (e) {
      toast(e.message || String(e));
      return false;
    } finally { busyEnd(); }
  }
  async function showText(doc, pages) {
    if (!Native.has) { toast('Text recognition is available in the Android app.'); return; }
    if (!(await ocrDoc(doc, pages))) return;
    const text = pages.length === 1 ? (pages[0].ocr.text || '') :
      pages.map(p => `— Page ${doc.pages.indexOf(p) + 1} —\n${p.ocr.text || ''}`).join('\n\n');
    sheet(`<h2>Text</h2><textarea class="field" id="ocrText" spellcheck="false">${esc(text)}</textarea>
      <div class="btns"><button class="btn ghost" data-a="copy">${icon('copy')}Copy</button><button class="btn" data-a="share">${icon('share')}Share</button></div>`,
    (el, api) => {
      const ta = el.querySelector('#ocrText');
      if (!text.trim()) ta.placeholder = 'No text found on this page.';
      el.querySelector('[data-a=copy]').onclick = async () => {
        try { await navigator.clipboard.writeText(ta.value); } catch (e) { ta.select(); document.execCommand('copy'); }
        toast('Copied');
      };
      el.querySelector('[data-a=share]').onclick = async () => {
        api.close();
        await deliver(new Blob([ta.value], { type: 'text/plain' }), fileName(doc.name, '.txt'), 'text/plain', 'share');
      };
    });
  }

  // ================================================================ EXPORT
  async function buildPdfBlob(doc, opts) {
    const pages = [];
    for (let i = 0; i < doc.pages.length; i++) {
      const p = doc.pages[i];
      if (!(await ensureProcessed(doc, p))) continue;
      const b = await CSDB.getBlob(p.id + ':p');
      pages.push({ jpeg: new Uint8Array(await b.arrayBuffer()), w: p.pw, h: p.ph, ocr: opts.ocr ? p.ocr : null });
    }
    if (!pages.length) throw new Error('No pages to export');
    const bytes = E.buildPdf(pages, { size: opts.size, margin: +opts.margin || 0, title: doc.name });
    return new Blob([bytes], { type: 'application/pdf' });
  }
  async function deliver(blob, name, mime, action) {
    if (Native.has) {
      const r = await Native.sendFile(blob, name, mime, action);
      if (!r.ok) throw new Error(r.error || 'Failed');
      return r;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    return { ok: true, detail: name };
  }
  async function exportPdf(doc, action, opts) {
    opts = Object.assign({ size: S.pageSize, margin: S.margin, ocr: S.ocrPdf && Native.has }, opts || {});
    if (opts.ocr) { if (!(await ocrDoc(doc, doc.pages, 'Making PDF searchable'))) opts.ocr = false; }
    busy(action === 'drive' ? 'Uploading to Google Drive…' : 'Creating PDF…');
    try {
      const blob = await buildPdfBlob(doc, opts);
      const name = fileName(doc.name, '.pdf');
      if (action === 'drive') {
        await CSDrive.Drive.savePdf(name, blob);
        toast('Saved to Google Drive › CleanScan');
      } else {
        const r = await deliver(blob, name, 'application/pdf', action);
        if (action === 'save') toast('Saved to ' + (r.detail || 'Downloads'));
      }
    } catch (e) {
      console.error(e);
      toast((action === 'drive' ? 'Drive upload failed: ' : 'Export failed: ') + (e.message || e), 4000);
    } finally { busyEnd(); }
  }
  async function exportImages(doc, action, pages) {
    pages = pages || doc.pages;
    busy('Preparing images…', 0);
    try {
      const names = [];
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i];
        await ensureProcessed(doc, p);
        const b = await CSDB.getBlob(p.id + ':p');
        const name = fileName(doc.name + (pages.length > 1 ? ` (${doc.pages.indexOf(p) + 1})` : ''), '.jpg');
        if (action === 'save') await deliver(b, name, 'image/jpeg', 'saveImage');
        else if (Native.has) { await Native.sendFile(b, name, 'image/jpeg', 'keep'); names.push(name); }
        else await deliver(b, name, 'image/jpeg', 'share');
        busyUpdate(null, (i + 1) / pages.length);
      }
      if (action === 'share' && Native.has) Native.shareKept(names, 'image/jpeg');
      if (action === 'save') toast(`Saved ${pages.length} image${pages.length > 1 ? 's' : ''} to Pictures/CleanScan`);
    } catch (e) {
      toast('Failed: ' + (e.message || e));
    } finally { busyEnd(); }
  }
  function shareSheet(doc, pages) {
    const one = pages && pages.length === 1;
    sheet(`<h2>Share</h2>
      ${one ? '' : `<button class="opt" data-a="pdf">${icon('pdf')}<div>PDF<small>All pages in one file</small></div></button>`}
      <button class="opt" data-a="jpg">${icon('image')}<div>${one ? 'Image (JPG)' : 'Images (JPG)'}<small>${one ? 'This page' : 'One image per page'}</small></div></button>
      <button class="opt" data-a="txt">${icon('text')}<div>Text<small>Recognised text${Native.has ? '' : ' (Android app only)'}</small></div></button>`,
    (el, api) => {
      const pdf = el.querySelector('[data-a=pdf]');
      if (pdf) pdf.onclick = () => { api.close(); exportPdf(doc, 'share'); };
      el.querySelector('[data-a=jpg]').onclick = () => { api.close(); exportImages(doc, 'share', pages); };
      el.querySelector('[data-a=txt]').onclick = () => { api.close(); showText(doc, pages || doc.pages); };
    });
  }
  function pdfSheet(doc) {
    const st = { size: S.pageSize, ocr: S.ocrPdf && Native.has };
    const seg = (k, vals) => `<div class="seg" data-k="${k}">${vals.map(([v, l]) => `<button data-v="${v}" class="${st[k] === v ? 'on' : ''}">${l}</button>`).join('')}</div>`;
    sheet(`<h2>PDF</h2>
      <div class="row"><span>Page size</span></div>
      ${seg('size', [['auto', 'Fit'], ['a4', 'A4'], ['letter', 'Letter']])}
      ${Native.has ? `<label class="row"><span>Searchable (hidden text layer)</span><input type="checkbox" class="switch" id="pdfOcr" ${st.ocr ? 'checked' : ''}></label>` : ''}
      <button class="opt" data-a="share">${icon('share')}<div>Share PDF<small>Email, WhatsApp, Drive…</small></div></button>
      <button class="opt" data-a="save">${icon('download')}<div>Save to phone<small>Downloads › CleanScan</small></div></button>
      <button class="opt" data-a="drive">${icon('cloud')}<div>Save to Google Drive<small>${account ? 'My Drive › CleanScan' : 'Sign in first in Settings'}</small></div></button>
      <button class="opt" data-a="open">${icon('pdf')}<div>Open PDF<small>In your PDF viewer</small></div></button>`,
    (el, api) => {
      el.querySelectorAll('.seg button').forEach(b => b.onclick = () => {
        const k = b.parentElement.dataset.k;
        st[k] = b.dataset.v;
        b.parentElement.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      });
      const ocrBox = el.querySelector('#pdfOcr');
      const run = action => {
        const opts = { size: st.size, ocr: ocrBox ? ocrBox.checked : false };
        api.close();
        if (action === 'drive' && !account) { go('settings'); toast('Sign in with Google to save to Drive'); return; }
        exportPdf(doc, action, opts);
      };
      ['share', 'save', 'drive', 'open'].forEach(a => { el.querySelector(`[data-a=${a}]`).onclick = () => run(a); });
      if (!Native.has) el.querySelector('[data-a=open]').classList.add('hidden');
    });
  }
  function docMoreSheet(doc) {
    sheet(`<h2>${esc(doc.name)}</h2>
      <button class="opt" data-a="rename">${icon('pencil')}<div>Rename</div></button>
      <button class="opt" data-a="images">${icon('image')}<div>Save pages to Gallery<small>Pictures › CleanScan</small></div></button>
      <button class="opt" data-a="filter">${icon('wand')}<div>Change filter for all pages</div></button>
      <button class="opt danger" data-a="del">${icon('trash')}<div>Delete document</div></button>`,
    (el, api) => {
      el.querySelector('[data-a=rename]').onclick = async () => { api.close(); if (await renameDoc(doc)) renderDoc(); };
      el.querySelector('[data-a=images]').onclick = () => { api.close(); exportImages(doc, 'save'); };
      el.querySelector('[data-a=filter]').onclick = () => { api.close(); filterAllSheet(doc); };
      el.querySelector('[data-a=del]').onclick = async () => {
        api.close();
        if (await confirmBox('Delete document?', `"${doc.name}" will be deleted${account ? ' from all your synced devices' : ''}.`, 'Delete', true)) {
          await deleteDoc(doc);
          go('home');
          renderHome();
          toast('Deleted');
        }
      };
    });
  }
  function filterAllSheet(doc) {
    sheet(`<h2>Filter for all pages</h2>` + Object.keys(FILTER_NAMES).map(f => `<button class="opt" data-f="${f}">${icon('wand')}<div>${FILTER_NAMES[f]}</div></button>`).join(''),
      (el, api) => {
        el.querySelectorAll('[data-f]').forEach(b => b.onclick = async () => {
          api.close();
          const f = b.dataset.f;
          const ids = [];
          doc.pages = doc.pages.map(p => {
            if (p.filter === f) return p;
            ids.push(p.id);
            return Object.assign({}, p, { filter: f, v: (p.v || 1) + 1, ocr: null, pending: true });
          });
          await touchDoc(doc);
          ids.forEach(id => Jobs.add(doc.id, id));
          S.filter = f;
          saveSettings();
          renderDoc();
        });
      });
  }

  // ================================================================ SYNC / ACCOUNT
  let syncTimer = 0;
  function scheduleSync(delay) {
    if (!account || !S.autoSync || !CSDrive.available()) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => CSDrive.Sync.run(), delay == null ? 3000 : delay);
  }
  async function nativeToken(interactive) {
    const r = await Native.authorize(interactive);
    if (!r.ok) throw Object.assign(new Error(r.error || 'Google sign-in failed'), { auth: true, code: r.code });
    return r.token;
  }
  function syncIcon(status) {
    const b = $('#syncBtn');
    const map = { off: 'cloud', idle: 'cloud', syncing: 'sync', ok: 'cloud-ok', error: 'cloud-off', auth: 'cloud-off' };
    b.querySelector('use').setAttribute('href', '#i-' + (map[status] || 'cloud'));
    b.classList.toggle('spinning', status === 'syncing');
    b.style.color = status === 'ok' ? 'var(--accent)' : (status === 'error' || status === 'auth') ? 'var(--danger)' : '';
    b.style.opacity = status === 'off' ? '.6' : '1';
  }
  async function refreshAfterSync() {
    if (screen === 'home') renderHome();
    if (screen === 'doc' && curDoc) {
      const d = await CSDB.getDoc(curDoc.id);
      if (!d || d.deleted) { go('home'); renderHome(); } else { curDoc = d; renderDoc(); }
    }
  }
  async function signIn() {
    if (!CSDrive.available()) { toast('Google sign-in works in the Android app.'); return; }
    busy('Signing in…');
    try {
      account = await CSDrive.Sync.signIn();
      busyUpdate('Syncing your scans…');
      const ok = await CSDrive.Sync.run();
      toast(ok ? `Signed in as ${account.email}` : 'Signed in, but sync failed: ' + ((CSDrive.Sync.error && CSDrive.Sync.error.message) || ''), 4000);
    } catch (e) {
      lastAuthError = e.message || String(e);
      if (!/cancel/i.test(lastAuthError)) toast('Sign-in failed', 3000);
    } finally { busyEnd(); }
    renderAccount();
    renderHome();
  }
  let lastAuthError = '';
  async function renderAccount() {
    const card = $('#accountCard');
    const last = await CSDB.kvGet('lastSync', 0);
    if (!account) {
      card.innerHTML = `<div class="account">
        <p>Sign in to back up your scans to your own Google Drive and see them on your other Android devices. Nothing is shared with anyone else.</p>
        <button class="btn google block" id="gSignIn">${icon('google')}Sign in with Google</button>
        ${lastAuthError ? `<div class="err-box">${esc(lastAuthError)}</div>` : ''}
      </div>`;
      $('#gSignIn').onclick = signIn;
      return;
    }
    const st = CSDrive.Sync.status, err = CSDrive.Sync.error;
    const initial = (account.name || account.email || '?').trim().charAt(0).toUpperCase();
    card.innerHTML = `<div class="account">
      <div class="who"><div class="avatar" ${account.photo ? `style="background-image:url('${esc(account.photo)}');color:transparent"` : ''}>${esc(initial)}</div>
        <div><b>${esc(account.name || 'Google account')}</b><p>${esc(account.email)}</p></div></div>
      <p>${st === 'syncing' ? 'Syncing…' : last ? 'Last synced ' + fmtAgo(last) : 'Not synced yet'}${CSDrive.Sync.stats && st === 'ok' ? '' : ''}</p>
      ${(st === 'error' || st === 'auth') && err ? `<div class="err-box">${esc(err.message || String(err))}</div>` : ''}
      <label class="row" style="min-height:40px"><span>Sync automatically</span><input type="checkbox" class="switch" id="autoSync" ${S.autoSync ? 'checked' : ''}></label>
      <div class="actions">
        <button class="btn" id="gSync">${icon('sync')}Sync now</button>
        <button class="btn ghost" id="gOut">Sign out</button>
      </div></div>`;
    $('#autoSync').onchange = e => { S.autoSync = e.target.checked; saveSettings(); if (S.autoSync) scheduleSync(0); };
    $('#gSync').onclick = async () => {
      if (st === 'auth') {
        try { await nativeToken(true); } catch (e) { toast(e.message || 'Sign-in failed'); return; }
      }
      const ok = await CSDrive.Sync.run();
      toast(ok ? 'Up to date' : 'Sync failed');
    };
    $('#gOut').onclick = async () => {
      if (!(await confirmBox('Sign out?', 'Scans stay on this phone. They stop syncing until you sign in again.', 'Sign out'))) return;
      await CSDrive.Sync.signOut();
      account = null;
      renderAccount();
    };
  }
  function fmtAgo(ts) {
    const s = (Date.now() - ts) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return fmtDate(ts);
  }

  // ================================================================ SETTINGS SCREEN
  async function renderSettings() {
    $('#setFilter').innerHTML = Object.keys(FILTER_NAMES).map(f => `<option value="${f}">${FILTER_NAMES[f]}</option>`).join('');
    $('#setFilter').value = S.filter;
    $('#setAuto').checked = S.auto;
    $('#setQuality').value = S.quality;
    $('#setPage').value = S.pageSize;
    $('#setMargin').value = String(S.margin);
    $('#setOcr').checked = S.ocrPdf;
    $('#setOcrRow').classList.toggle('hidden', !Native.has);
    $('#appVersion').textContent = Native.info.version ? 'v' + Native.info.version : '';
    const est = await CSDB.estimate();
    const docs = await liveDocs();
    const pages = docs.reduce((n, d) => n + d.pages.length, 0);
    $('#storageInfo').textContent = `${docs.length} document${docs.length === 1 ? '' : 's'}, ${pages} page${pages === 1 ? '' : 's'}` + (est && est.usage ? ` · ${(est.usage / 1048576).toFixed(1)} MB on this phone` : '');
    renderAccount();
  }

  // ================================================================ wiring
  function bind() {
    // home
    $('#homeScan').onclick = () => startCapture(null, 'home');
    $('#homeImport').onclick = () => importSheet(null);
    $('#settingsBtn').onclick = () => go('settings');
    $('#syncBtn').onclick = async () => {
      if (!account) { go('settings'); return; }
      const st = CSDrive.Sync.status;
      if (st === 'auth') { go('settings'); return; }
      const ok = await CSDrive.Sync.run();
      toast(ok ? 'Up to date' : 'Sync failed: ' + ((CSDrive.Sync.error && CSDrive.Sync.error.message) || ''), 3500);
    };
    let st = 0;
    $('#search').oninput = e => { homeQuery = e.target.value; clearTimeout(st); st = setTimeout(renderHome, 150); };
    $('#docList').onclick = e => {
      const more = e.target.closest('[data-more]');
      if (more) { CSDB.getDoc(more.dataset.more).then(d => d && docMenu(d)); return; }
      const it = e.target.closest('.doc-item');
      if (it) openDoc(it.dataset.id);
    };
    backHandlers.home = null;
    showHooks.home = () => renderHome();

    // file inputs
    $('#filePick').onchange = e => {
      const files = Array.from(e.target.files || []);
      if (screen === 'camera') { Cam.stop(); }
      if (files.length) importFiles(files);
      else if (screen === 'camera') Cam.open();
    };
    $('#fileCapture').onchange = e => {
      const files = Array.from(e.target.files || []);
      if (files.length) importFiles(files);
    };

    // camera
    showHooks.camera = () => Cam.open();
    const leaveCamera = async () => {
      if (flow.captures.length && S.mode === 'batch') {
        if (!(await confirmBox('Discard photos?', `${flow.captures.length} captured page(s) will be lost.`, 'Discard', true))) return;
      }
      Cam.stop();
      flow.captures.forEach(c => { c.bmp && c.bmp.close && c.bmp.close(); if (c.thumbUrl) URL.revokeObjectURL(c.thumbUrl); });
      flow.captures = [];
      if (flow.returnTo === 'doc' && curDoc) openDoc(curDoc.id); else go('home');
    };
    backHandlers.camera = leaveCamera;
    $('#camClose').onclick = leaveCamera;
    $('#shutter').onclick = () => Cam.capture();
    $('#camTorch').onclick = () => Cam.setTorch(!Cam.torch);
    $('#camAuto').onclick = () => {
      S.auto = !S.auto;
      saveSettings();
      $('#camAuto').classList.toggle('on', S.auto);
      toast(S.auto ? 'Auto-capture on' : 'Auto-capture off', 1200);
    };
    $$('.mode').forEach(b => b.onclick = () => {
      S.mode = b.dataset.mode;
      saveSettings();
      $$('.mode').forEach(x => x.classList.toggle('active', x === b));
    });
    $('#camDone').onclick = () => {
      if (!flow.captures.length) return;
      Cam.stop();
      const caps = flow.captures;
      caps.forEach(c => { if (c.thumbUrl) URL.revokeObjectURL(c.thumbUrl); });
      saveCaptures(caps);
    };
    $('#camImport').onclick = () => { $('#filePick').value = ''; $('#filePick').click(); };
    $('#camErrImport').onclick = () => { $('#filePick').value = ''; $('#filePick').click(); };
    $('#camSystem').onclick = () => { $('#fileCapture').value = ''; $('#fileCapture').click(); };
    $('#cropStage').addEventListener('pointerdown', e => Crop.down(e));
    $('#cropStage').addEventListener('pointermove', e => Crop.move(e));
    $('#cropStage').addEventListener('pointerup', () => Crop.up());
    $('#cropStage').addEventListener('pointercancel', () => Crop.up());
    window.addEventListener('resize', () => { if (screen === 'crop') Crop.layout(); if (screen === 'edit') Edit.layout(); });

    // crop
    const cropBack = () => {
      if (Crop.opts.mode === 'new') { flow.captures = []; go('camera'); }
      else go('page');
    };
    backHandlers.crop = cropBack;
    $('#cropBack').onclick = cropBack;
    $('#cropAuto').onclick = () => {
      const det = detectOn(Crop.item.bmp, 640);
      if (det) { Crop.pts = det.quad; Crop.render(); } else toast('No document edges found');
    };
    $('#cropFull').onclick = () => { Crop.pts = E.defaultQuad(Crop.item.ow, Crop.item.oh, 0); Crop.render(); };
    $('#cropRotate').onclick = () => {
      // rotate the whole photo (and the borders with it)
      const it = Crop.item;
      const c = drawRotated(it.bmp, 90, Math.max(it.ow, it.oh));
      const oldH = it.oh;
      createImageBitmap(c).then(async bmp => {
        it.bmp.close && it.bmp.close();
        it.bmp = bmp;
        it.ow = c.width; it.oh = c.height;
        Crop.pts = Crop.pts.map(p => [oldH - p[1], p[0]]);
        Crop.pts = E.order(Crop.pts);
        it.origBlob = await canvasBlob(c, 'image/jpeg', 0.9);
        it.rotatedOriginal = true;
        Crop.layout();
      });
    };
    $('#cropOk').onclick = async () => {
      const it = Crop.item;
      it.quad = E.order(Crop.pts);
      if (Crop.opts.mode === 'recrop') {
        busy('Saving page…');
        try {
          const doc = await docFor(Crop.opts.docId);
          const idx = doc.pages.findIndex(p => p.id === Crop.opts.pageId);
          doc.pages[idx] = await stagePage(it, doc.pages[idx], await quickThumb(it));
          await touchDoc(doc);
          Jobs.add(doc.id, doc.pages[idx].id);
          busyEnd();
          Viewer.reload(doc, idx);
          go('page');
        } catch (e) { busyEnd(); toast(e.message || String(e)); }
      } else {
        Edit.open(it, Crop.opts);
      }
    };

    // edit
    const editBack = () => {
      if (Edit.opts.mode === 'page') go('page');
      else openCrop(Edit.item, Edit.opts);
    };
    backHandlers.edit = editBack;
    $('#editBack').onclick = editBack;
    $('#editCrop').onclick = () => {
      if (Edit.opts.mode === 'page') openCrop(Edit.item, Object.assign({}, Edit.opts, { mode: 'recrop' }));
      else openCrop(Edit.item, Edit.opts);
    };
    $('#filterRow').onclick = e => { const b = e.target.closest('.fchip'); if (b) Edit.setFilter(b.dataset.f); };
    $('#editRotL').onclick = () => Edit.rotate(-90);
    $('#editRotR').onclick = () => Edit.rotate(90);
    $('#editAdjust').onclick = () => $('#adjustPanel').classList.toggle('hidden');
    const adj = () => {
      Edit.item.bright = +$('#adjBright').value;
      Edit.item.contrast = +$('#adjContrast').value;
      Edit.layout();
    };
    $('#adjBright').oninput = adj;
    $('#adjContrast').oninput = adj;
    $('#editOk').onclick = finishEdit;

    // document
    backHandlers.doc = () => { go('home'); };
    $('#docBack').onclick = () => go('home');
    $('#docTitle').onclick = async () => { if (await renameDoc(curDoc)) renderDoc(); };
    $('#docMore').onclick = () => docMoreSheet(curDoc);
    $('#docAdd').onclick = () => startCapture(curDoc.id, 'doc');
    $('#docImport').onclick = () => importSheet(curDoc.id);
    $('#docText').onclick = () => showText(curDoc, curDoc.pages);
    $('#docShare').onclick = () => shareSheet(curDoc, null);
    $('#docExport').onclick = () => pdfSheet(curDoc);
    setupReorder();

    // page viewer
    backHandlers.page = () => { openDoc(curDoc.id); };
    $('#pageBack').onclick = () => openDoc(curDoc.id);
    $('#pageEdit').onclick = () => editPage('edit');
    $('#pageCrop').onclick = () => editPage('crop');
    $('#pageRotate').onclick = rotatePage;
    $('#pageDelete').onclick = deletePage;
    $('#pageText').onclick = () => showText(curDoc, [curDoc.pages[Viewer.idx]]);
    $('#pageShare').onclick = () => shareSheet(curDoc, [curDoc.pages[Viewer.idx]]);
    Viewer.setup();

    // settings
    backHandlers.settings = () => go('home');
    $('#setBack').onclick = () => go('home');
    showHooks.settings = () => renderSettings();
    $('#setFilter').onchange = e => { S.filter = e.target.value; saveSettings(); };
    $('#setAuto').onchange = e => { S.auto = e.target.checked; saveSettings(); };
    $('#setQuality').onchange = e => { S.quality = e.target.value; saveSettings(); };
    $('#setPage').onchange = e => { S.pageSize = e.target.value; saveSettings(); };
    $('#setMargin').onchange = e => { S.margin = +e.target.value; saveSettings(); };
    $('#setOcr').onchange = e => { S.ocrPdf = e.target.checked; saveSettings(); };

    if (window.matchMedia) matchMedia('(prefers-color-scheme: dark)').addEventListener('change', themeBars);
  }

  // ---------------------------------------------------------------- import (photos, PDFs)
  let pdfTarget = null, importBusy = false;
  function importSheet(target) {
    if (!Native.has) { pickImages(target, target ? 'doc' : 'home'); return; }
    sheet(`<h2>Import</h2>
      <button class="opt" data-a="img">${icon('image')}<div>Photos<small>From your gallery — borders are found automatically</small></div></button>
      <button class="opt" data-a="pdf">${icon('pdf')}<div>PDF files<small>${target ? 'Pages are added to this document' : 'Each PDF becomes a document'}</small></div></button>
      <p>From CamScanner: open a document, tap Share › PDF and choose CleanScan.</p>`,
    (el, api) => {
      el.querySelector('[data-a=img]').onclick = () => { api.close(); pickImages(target, target ? 'doc' : 'home'); };
      el.querySelector('[data-a=pdf]').onclick = () => { api.close(); pdfTarget = target; Native.pickPdfs(); };
    });
  }
  function importStatus(text) {
    if (!importBusy) { importBusy = true; busy(text); } else busyUpdate(text);
  }
  function importDone() { if (importBusy) { importBusy = false; busyEnd(); } }

  /** PDF pages are already scans: keep them as they are (whole page, no filter). */
  async function importPdfPages(name, files, target) {
    let doc = target ? await docFor(target) : null;
    if (!doc || doc.deleted) {
      const nm = String(name || '').replace(/\.pdf$/i, '').trim() || 'Imported PDF';
      doc = { id: uid(), name: nm, created: Date.now(), modified: Date.now(), pages: [] };
    }
    for (let i = 0; i < files.length; i++) {
      importStatus(`Adding ${doc.name} — page ${i + 1} of ${files.length}`);
      const blob = files[i];
      let bmp;
      try { bmp = await decode(blob); } catch (e) { continue; }
      const w = bmp.width, h = bmp.height;
      const thumb = await thumbOf(bmp, 360);
      bmp.close && bmp.close();
      const page = { id: uid(), v: 1, quad: [[0, 0], [w, 0], [w, h], [0, h]], ow: w, oh: h, rot: 0, filter: 'original', bright: 0, contrast: 0, pw: w, ph: h, ocr: null };
      await CSDB.putBlob(page.id + ':p', blob);
      await CSDB.putBlob(page.id + ':t', thumb);
      doc.pages.push(page);
    }
    if (!doc.pages.length) return null;
    await touchDoc(doc);
    return doc;
  }

  // files handed over by Android: "Share › CleanScan", "Open with", or the PDF picker
  async function onIncoming() {
    let groups = Native.takeIncoming();
    if (!groups.length) { importDone(); return; }
    if (typeof groups[0] === 'string') groups = [{ kind: 'images', src: 'share', files: groups }];
    if (screen === 'camera') Cam.stop();
    const images = [], names = [];
    let lastDoc = null, nDocs = 0, nPages = 0;
    try {
      for (const g of groups) {
        const files = [];
        for (const n of g.files) {
          names.push(n);
          try {
            const r = await fetch('/_in/' + encodeURIComponent(n));
            if (r.ok) files.push(new File([await r.blob()], n, { type: g.kind === 'pdf' ? 'image/jpeg' : '' }));
          } catch (e) { /* skip */ }
        }
        if (g.kind === 'pdf') {
          const d = await importPdfPages(g.name, files, g.src === 'picker' ? pdfTarget : null);
          if (d) { lastDoc = d; nDocs++; nPages += files.length; }
        } else images.push(...files);
      }
    } catch (e) {
      console.error(e);
      toast('Import failed: ' + (e.message || e), 4000);
    } finally {
      Native.removeIncoming(names);
      importDone();
    }
    if (images.length) {
      flow.target = null;
      flow.returnTo = 'home';
      await importFiles(images);
    } else if (lastDoc) {
      toast(nDocs > 1 ? `Imported ${nDocs} PDFs (${nPages} pages)` : `Imported ${nPages} page${nPages === 1 ? '' : 's'}`);
      if (nDocs > 1 && !pdfTarget) { go('home'); renderHome(); } else openDoc(lastDoc.id);
    }
    pdfTarget = null;
  }

  let pausedAt = 0;
  window.CSApp = {
    back: () => handleBack(),
    onPause() { pausedAt = Date.now(); if (screen === 'camera') Cam.stop(); },
    onResume() {
      if (screen === 'camera' && !Cam.stream) Cam.open();
      if (account && S.autoSync && Date.now() - pausedAt > 60e3) scheduleSync(500);
    },
    onIncoming: () => onIncoming(),
    onImportStatus: t => importStatus(t),
    // used by tests
    _state: () => ({ screen, flow, S, account, sync: CSDrive.Sync.status })
  };

  async function init() {
    await loadSettings();
    account = await CSDB.kvGet('account', null);
    if (Native.has) {
      CSDrive.init({ getToken: nativeToken, hooks: { makeThumb, onLocalChange: refreshAfterSync } });
    }
    CSDrive.Sync.on(s => {
      syncIcon(account ? s : 'off');
      if (screen === 'settings') renderAccount();
    });
    syncIcon(account ? 'idle' : 'off');
    bind();
    themeBars();
    Proc.warm();
    await renderHome();
    for (const d of await liveDocs()) for (const p of d.pages) if (p.pending) Jobs.add(d.id, p.id);
    Native.ready();
    if (account) scheduleSync(800);
  }
  init().catch(e => { console.error(e); toast('Startup error: ' + (e.message || e), 6000); });
})();
