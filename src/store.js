/**
 * Persistence Layer (`src/store.js`)
 * - IndexedDB (`terry_scanner_db`) stores high-res source & processed JPEG Blobs
 *   so iOS Safari reloads never lose scanned pages and RAM stays bounded.
 * - localStorage (`terry_scanner_settings_v1`) stores user scanner preferences.
 */

const DB_NAME = 'terry_scanner_db';
const DB_VERSION = 1;
const STORE_PAGES = 'pages';
const SETTINGS_KEY = 'terry_scanner_settings_v1';

export const DEFAULT_SETTINGS = {
  filter: 'natural-color',
  strength: 55,
  exposure: 0,
  isFrameLocked: false,
  lockedQuad: null,
  isBookMode: false,
  autoShutter: true,
  bookDirection: 'ltr', // 'ltr' or 'rtl'
  pageMode: 'a4-fit',   // 'a4-fit' or 'native'
  padToEven: true,
  qualityMode: 'high',  // 'standard' or 'high'
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed, isFrameLocked: false };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore quota errors in private mode
  }
}

let dbPromise = null;

export function openScannerDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PAGES)) {
        const store = db.createObjectStore(STORE_PAGES, { keyPath: 'id' });
        store.createIndex('order', 'order', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export async function getAllPages() {
  const db = await openScannerDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readonly');
    const store = tx.objectStore(STORE_PAGES);
    const req = store.getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function putPage(page) {
  const db = await openScannerDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    tx.objectStore(STORE_PAGES).put(page);
    tx.oncomplete = () => resolve(page);
    tx.onerror = () => reject(tx.error);
  });
}

export async function putPagesBatch(pages) {
  if (!pages || pages.length === 0) return;
  const db = await openScannerDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    const store = tx.objectStore(STORE_PAGES);
    for (const p of pages) {
      store.put(p);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deletePage(id) {
  const db = await openScannerDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    tx.objectStore(STORE_PAGES).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearAllPages() {
  const db = await openScannerDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PAGES, 'readwrite');
    tx.objectStore(STORE_PAGES).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
