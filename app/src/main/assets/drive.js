/* CleanScan Google Drive sync.
 * Scans live in the hidden appDataFolder of the user's own Drive:
 *   d_<docId>.json                 document (names, page order, crop, filter, OCR)
 *   i_<docId>_<pageId>_o.jpg       original photo (so pages can be re-cropped)
 *   i_<docId>_<pageId>_<v>.jpg     processed scan, version v
 * Each document is last-writer-wins on its `modified` time (kept in appProperties.m,
 * so comparing needs only one list call). Deletions travel as tombstones. */
(function () {
  'use strict';
  const API = 'https://www.googleapis.com/drive/v3';
  const UP = 'https://www.googleapis.com/upload/drive/v3';
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  let tokenFn = null, token = null, tokenTime = 0;

  async function getToken(force) {
    if (!tokenFn) throw new Error('Drive is not available');
    if (!force && token && Date.now() - tokenTime < 40 * 60e3) return token;
    token = await tokenFn(false);
    tokenTime = Date.now();
    return token;
  }

  async function api(method, url, opts) {
    opts = opts || {};
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const t = await getToken(!!(lastErr && lastErr.status === 401));
      let res;
      try {
        res = await fetch(url, { method, headers: Object.assign({ Authorization: 'Bearer ' + t }, opts.headers || {}), body: opts.body });
      } catch (e) {
        lastErr = Object.assign(new Error('No connection to Google Drive'), { status: 0 });
        await sleep(700 * (attempt + 1));
        continue;
      }
      if (res.ok) {
        if (opts.blob) return res.blob();
        if (res.status === 204) return null;
        const txt = await res.text();
        return txt ? JSON.parse(txt) : null;
      }
      let msg = res.statusText || ('HTTP ' + res.status);
      try { const j = await res.json(); msg = (j.error && (j.error.message || j.error)) || msg; } catch (e) { /* not json */ }
      lastErr = Object.assign(new Error(String(msg)), { status: res.status });
      if (res.status === 401) { token = null; continue; }
      if (res.status === 429 || res.status >= 500 || (res.status === 403 && /rate|quota exceeded|limit/i.test(msg))) {
        await sleep(800 * Math.pow(2, attempt));
        continue;
      }
      throw lastErr;
    }
    throw lastErr;
  }

  function multipart(meta, blob, mime) {
    const b = 'cs' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const body = new Blob([
      `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`, JSON.stringify(meta),
      `\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`, blob, `\r\n--${b}--\r\n`
    ]);
    return { body, headers: { 'Content-Type': 'multipart/related; boundary=' + b } };
  }

  const FIELDS = 'id,name,modifiedTime,appProperties';
  const Drive = {
    async list() {
      const files = [];
      let pt = null;
      do {
        const url = API + '/files?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(' + FIELDS + ',size)' + (pt ? '&pageToken=' + encodeURIComponent(pt) : '');
        const r = await api('GET', url);
        files.push(...(r.files || []));
        pt = r.nextPageToken;
      } while (pt);
      return files;
    },
    create(name, blob, mime, appProperties, parents) {
      const m = multipart({ name, parents: parents || ['appDataFolder'], appProperties: appProperties || {}, mimeType: mime }, blob, mime);
      return api('POST', UP + '/files?uploadType=multipart&fields=' + FIELDS, m);
    },
    update(id, blob, mime, meta) {
      const m = multipart(meta || {}, blob, mime);
      return api('PATCH', UP + '/files/' + encodeURIComponent(id) + '?uploadType=multipart&fields=' + FIELDS, m);
    },
    download(id) { return api('GET', API + '/files/' + encodeURIComponent(id) + '?alt=media', { blob: true }); },
    async remove(id) {
      try { await api('DELETE', API + '/files/' + encodeURIComponent(id)); } catch (e) { if (e.status !== 404) throw e; }
    },
    about() { return api('GET', API + '/about?fields=user(displayName,emailAddress,photoLink),storageQuota(limit,usage)'); },
    async folder(name) {
      const q = encodeURIComponent(`name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
      const r = await api('GET', API + '/files?spaces=drive&q=' + q + '&fields=files(id,name)');
      if (r.files && r.files.length) return r.files[0].id;
      const f = await api('POST', API + '/files?fields=id', {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder' })
      });
      return f.id;
    },
    /** Visible copy in My Drive > CleanScan (replaces a previous copy with the same name). */
    async savePdf(name, blob) {
      const fid = await Drive.folder('CleanScan');
      const q = encodeURIComponent(`name='${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and '${fid}' in parents and trashed=false`);
      const r = await api('GET', API + '/files?spaces=drive&q=' + q + '&fields=files(id)');
      if (r.files && r.files.length) return Drive.update(r.files[0].id, blob, 'application/pdf', {});
      return Drive.create(name, blob, 'application/pdf', {}, [fid]);
    }
  };

  const listeners = new Set();
  const Sync = {
    status: 'off', // off | idle | syncing | ok | error | auth
    error: null,
    busy: false,
    again: false,
    stats: null,
    hooks: { makeThumb: async b => b, onLocalChange: () => {} },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(s, err) { this.status = s; this.error = err || null; listeners.forEach(f => { try { f(s, err); } catch (e) { /* ignore */ } }); },

    async signIn() {
      token = await tokenFn(true);
      tokenTime = Date.now();
      const about = await Drive.about();
      const u = (about && about.user) || {};
      const acct = { email: u.emailAddress || '', name: u.displayName || '', photo: u.photoLink || '', since: Date.now() };
      await CSDB.kvSet('account', acct);
      return acct;
    },
    async signOut() {
      token = null;
      await CSDB.kvSet('account', null);
      await CSDB.kvSet('lastSync', 0);
      this.set('off');
    },

    /** Run a full sync; concurrent calls fold into one extra pass. */
    async run() {
      const acct = await CSDB.kvGet('account', null);
      if (!acct) { this.set('off'); return false; }
      if (this.busy) { this.again = true; return this.busyPromise; }
      this.busy = true;
      this.set('syncing');
      this.busyPromise = (async () => {
        try {
          do { this.again = false; await this._run(); } while (this.again);
          await CSDB.kvSet('lastSync', Date.now());
          this.set('ok');
          return true;
        } catch (e) {
          const auth = e && (e.auth || e.status === 401);
          this.set(auth ? 'auth' : 'error', e);
          return false;
        } finally {
          this.busy = false;
        }
      })();
      return this.busyPromise;
    },

    async _run() {
      const stats = { up: 0, down: 0, removed: 0 };
      const files = await Drive.list();
      const byName = new Map(files.map(f => [f.name, f]));
      const remoteDocs = new Map();
      for (const f of files) {
        const m = /^d_([a-z0-9]+)\.json$/.exec(f.name);
        if (m) remoteDocs.set(m[1], f);
      }
      const locals = await CSDB.allDocs();
      const localMap = new Map(locals.map(d => [d.id, d]));
      const ids = new Set([...localMap.keys(), ...remoteDocs.keys()]);
      const finalDocs = new Map();
      const skip = new Set(); // documents with pages still being rendered: upload them next time
      let changed = false;
      for (const id of ids) {
        const L = localMap.get(id), Rf = remoteDocs.get(id);
        const Rm = Rf ? +((Rf.appProperties && Rf.appProperties.m) || 0) : -1;
        const Lm = L ? (L.modified || 0) : -1;
        if (L && (!Rf || Lm > Rm)) {
          if (!L.deleted && L.pages.some(p => p.pending)) { skip.add(id); continue; }
          if (!L.deleted || Rf) { await this.uploadDoc(L, Rf, byName); stats.up++; }
          finalDocs.set(id, L);
        } else if (Rf && (!L || Rm > Lm)) {
          const d = await this.downloadDoc(Rf, L, byName);
          finalDocs.set(id, d);
          changed = true;
          stats.down++;
        } else {
          finalDocs.set(id, L);
        }
      }
      stats.removed = await this.gc(files, finalDocs, skip);
      this.stats = stats;
      if (changed) this.hooks.onLocalChange();
    },

    async uploadDoc(L, Rf, byName) {
      if (!L.deleted) {
        for (const p of L.pages) {
          const on = `i_${L.id}_${p.id}_o.jpg`, pn = `i_${L.id}_${p.id}_${p.v}.jpg`;
          if (!byName.has(on)) {
            const b = await CSDB.getBlob(p.id + ':o');
            if (b) byName.set(on, await Drive.create(on, b, 'image/jpeg', { doc: L.id }));
          }
          if (!byName.has(pn)) {
            const b = await CSDB.getBlob(p.id + ':p');
            if (b) byName.set(pn, await Drive.create(pn, b, 'image/jpeg', { doc: L.id }));
          }
        }
      }
      const json = new Blob([JSON.stringify(L)], { type: 'application/json' });
      const props = { m: String(L.modified || 0), del: L.deleted ? '1' : '0' };
      if (Rf) await Drive.update(Rf.id, json, 'application/json', { appProperties: props });
      else {
        const f = await Drive.create(`d_${L.id}.json`, json, 'application/json', props);
        byName.set(f.name, f);
      }
    },

    async downloadDoc(Rf, L, byName) {
      const R = JSON.parse(await (await Drive.download(Rf.id)).text());
      // a local edit made while we were downloading wins; it uploads next pass
      const now = await CSDB.getDoc(R.id);
      if (now && L && now.modified !== L.modified) { this.again = true; return now; }
      if (R.deleted) {
        if (L && L.pages) for (const p of L.pages) await CSDB.delPageBlobs(p.id);
        const tomb = { id: R.id, name: R.name, created: R.created, modified: R.modified, deleted: true, pages: [] };
        await CSDB.putDoc(tomb);
        return tomb;
      }
      const localPages = new Map(((L && !L.deleted && L.pages) || []).map(p => [p.id, p]));
      for (const p of R.pages) {
        const lp = localPages.get(p.id);
        if (!(await CSDB.hasBlob(p.id + ':o'))) {
          const f = byName.get(`i_${R.id}_${p.id}_o.jpg`);
          if (f) await CSDB.putBlob(p.id + ':o', await Drive.download(f.id));
        }
        if (!lp || lp.v !== p.v || !(await CSDB.hasBlob(p.id + ':p'))) {
          const f = byName.get(`i_${R.id}_${p.id}_${p.v}.jpg`);
          if (f) {
            const b = await Drive.download(f.id);
            await CSDB.putBlob(p.id + ':p', b);
            await CSDB.putBlob(p.id + ':t', await this.hooks.makeThumb(b));
          }
        }
      }
      for (const pid of localPages.keys()) if (!R.pages.some(p => p.id === pid)) await CSDB.delPageBlobs(pid);
      const doc = Object.assign({}, R, { deleted: false });
      await CSDB.putDoc(doc);
      return doc;
    },

    // Remove images no document refers to any more. Images of documents we don't
    // know yet, or written in the last half hour, are left alone: another device
    // may be in the middle of uploading them.
    async gc(files, finalDocs, skip) {
      const keep = new Set();
      for (const [id, d] of finalDocs) {
        if (!d || d.deleted) continue;
        for (const p of d.pages) { keep.add(`i_${id}_${p.id}_o.jpg`); keep.add(`i_${id}_${p.id}_${p.v}.jpg`); }
      }
      const cutoff = Date.now() - 30 * 60e3;
      let n = 0;
      for (const f of files) {
        if (!f.name.startsWith('i_') || keep.has(f.name)) continue;
        const m = /^i_([a-z0-9]+)_/.exec(f.name);
        const d = m && finalDocs.get(m[1]);
        if (!d || (skip && skip.has(m[1]))) continue;
        if (!d.deleted && new Date(f.modifiedTime).getTime() > cutoff) continue;
        await Drive.remove(f.id);
        n++;
      }
      return n;
    }
  };

  self.CSDrive = {
    Drive, Sync,
    init(opts) {
      tokenFn = opts.getToken;
      Object.assign(Sync.hooks, opts.hooks || {});
    },
    available: () => !!tokenFn,
    _reset() { token = null; tokenTime = 0; }
  };
})();
