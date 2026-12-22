// Piton — stockage local (IndexedDB). Les données ne quittent jamais le téléphone.
const DB_NAME = 'piton';
const VERSION = 1;

let _db;
function open() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('images')) db.createObjectStore('images');
    };
    req.onsuccess = () => { _db = req.result; resolve(_db); };
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const r = fn(s);
    t.oncomplete = () => resolve(r && 'result' in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
  }));
}

export const emptyState = () => ({
  version: 1, bankrolls: [], tickets: [], transactions: [], audit: [], books: {}, settings: { currency: '€' },
});

export async function loadState() {
  const s = await tx('kv', 'readonly', (st) => st.get('state'));
  return s ? { ...emptyState(), ...s } : emptyState();
}
export const saveState = (state) => tx('kv', 'readwrite', (st) => st.put(state, 'state'));
export const putImage = (id, blob) => tx('images', 'readwrite', (st) => st.put(blob, id));
export const getImage = (id) => tx('images', 'readonly', (st) => st.get(id));
export const deleteImage = (id) => tx('images', 'readwrite', (st) => st.delete(id));
export const allImageKeys = () => tx('images', 'readonly', (st) => st.getAllKeys());

/** Demande au navigateur de ne pas effacer les données (utile sur iPhone). */
export async function requestPersist() {
  try { return navigator.storage?.persist ? await navigator.storage.persist() : false; } catch { return false; }
}

export async function sha256(blob) {
  const buf = await blob.arrayBuffer();
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const blobToDataURL = (blob) => new Promise((res, rej) => {
  const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob);
});
const dataURLToBlob = async (d) => (await fetch(d)).blob();

/** Sauvegarde complète (données + captures) en un seul fichier JSON. */
export async function exportAll(state, withImages = true) {
  const images = {};
  if (withImages) {
    for (const k of await allImageKeys()) {
      const b = await getImage(k);
      if (b) images[k] = await blobToDataURL(b);
    }
  }
  return JSON.stringify({ app: 'Piton', exportedAt: new Date().toISOString(), state, images });
}

export async function importAll(json) {
  const data = JSON.parse(json);
  if (data.app !== 'Piton' || !data.state) throw new Error('Fichier de sauvegarde Piton invalide');
  for (const [k, d] of Object.entries(data.images || {})) await putImage(k, await dataURLToBlob(d));
  await saveState(data.state);
  return data.state;
}
