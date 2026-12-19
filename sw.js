'use strict';

const VERSION = 'v1.0.0-c111ff4976';
const CACHE_PREFIX = `na-kontroli::${encodeURIComponent(self.registration.scope)}::`;
const CACHE_NAME = `${CACHE_PREFIX}${VERSION}`;

const APP_FILES = [
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/store.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
];

const APP_URLS = new Set(APP_FILES.map((path) => new URL(path, self.registration.scope).href));
const INDEX_URL = new URL('./index.html', self.registration.scope).href;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const urls = [...APP_URLS];
    for (let i = 0; i < urls.length; i += 4) {
      const batch = urls.slice(i, i + 4);
      await Promise.all(batch.map(async (url) => {
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (!response.ok) throw new Error(`Failed to cache ${url}: ${response.status}`);
        await cache.put(url, response);
      }));
    }
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
        .map((name) => caches.delete(name)),
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      return (await cache.match(INDEX_URL)) || fetch(request);
    })());
    return;
  }

  const canonicalURL = new URL(url.pathname, url.origin).href;
  if (APP_URLS.has(canonicalURL)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      return (await cache.match(canonicalURL)) || fetch(request);
    })());
  }
});
