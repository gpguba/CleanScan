/* CleanScan local storage (IndexedDB).
 * docs:  {id, name, created, modified, deleted, pages:[page]}
 *        page: {id, v, quad, ow, oh, rot, filter, bright, contrast, pw, ph, ocr}
 * blobs: {k, b}  keys "<pageId>:o" original photo, ":p" processed scan, ":t" thumbnail
 * kv:    {k, v}  settings and sync state */
(function () {
  'use strict';
  let dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('cleanscan', 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'k' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      let out;
      const req = fn(s);
      if (req) req.onsuccess = () => { out = req.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('aborted'));
    });
  }
  const DB = {
    allDocs: () => tx('docs', 'readonly', s => s.getAll()).then(a => a || []),
    getDoc: id => tx('docs', 'readonly', s => s.get(id)),
    putDoc: doc => tx('docs', 'readwrite', s => s.put(doc)),
    delDoc: id => tx('docs', 'readwrite', s => s.delete(id)),
    getBlob: k => tx('blobs', 'readonly', s => s.get(k)).then(r => r ? r.b : null),
    hasBlob: k => tx('blobs', 'readonly', s => s.getKey(k)).then(r => r != null),
    putBlob: (k, b) => tx('blobs', 'readwrite', s => s.put({ k, b })),
    delBlob: k => tx('blobs', 'readwrite', s => s.delete(k)),
    async delPageBlobs(pageId) {
      await tx('blobs', 'readwrite', s => { s.delete(pageId + ':o'); s.delete(pageId + ':p'); s.delete(pageId + ':t'); });
    },
    kvGet: (k, def) => tx('kv', 'readonly', s => s.get(k)).then(r => r ? r.v : def),
    kvSet: (k, v) => tx('kv', 'readwrite', s => s.put({ k, v })),
    async estimate() {
      try { return await navigator.storage.estimate(); } catch (e) { return null; }
    }
  };
  self.CSDB = DB;
})();
