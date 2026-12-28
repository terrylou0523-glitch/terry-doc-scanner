const CACHE_NAME = 'terry-scanner-v9';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './styles/app.css?v=2026.12.28.3',
  './src/app.js',
  './src/auto-shutter.js',
  './src/cv-quad.js',
  './src/stabilizer.js',
  './src/cv-warp.js',
  './src/cv-enhance.js',
  './src/cv-book.js',
  './src/pdf-writer.js',
  './src/store.js',
  './src/naming.js',
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('terry-scanner-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Network-first so GitHub Pages updates apply immediately, with offline cache fallback
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
