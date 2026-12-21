'use strict';

const base = new URL(self.registration.scope);
const cachePrefix = 'rabota-03:' + base.pathname + ':';
const cacheName = cachePrefix + '0.2.0';
const index = new URL('./index.html', base);
const assets = ['calendar-config.js', 'google-calendar.js', 'drive-config.js', 'drive-backup.js', 'google-sync.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']
  .map(path => new URL(path, base).href);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    const files = [index.href, ...assets].map(url => new Request(url, {cache:'reload'}));
    await cache.addAll(files);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key.startsWith(cachePrefix) && key !== cacheName)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== base.origin) return;
  if (request.mode === 'navigate' && (url.pathname === base.pathname || url.pathname === index.pathname)) {
    event.respondWith((async () => {
      try { return await fetch(request); }
      catch { return (await caches.open(cacheName)).match(index.href); }
    })());
    return;
  }
  if (assets.includes(url.href)) {
    event.respondWith((async () => (await (await caches.open(cacheName)).match(request)) || fetch(request))());
  }
});
