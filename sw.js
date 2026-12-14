/* ==========================================================================
   CYBERRAKSHAK PWA SERVICE WORKER — v6.0
   ========================================================================== */

const CACHE_NAME = 'cyberrakshak-v6.0';
const ASSETS = [
    './',
    './index.html',
    './login.html',
    './style.css',
    './style-modern-auth.css',
    './script.js',
    './manifest.json'
];

self.addEventListener('install', (e) => {
    e.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
            console.log('[ServiceWorker] Caching core static assets');
            return Promise.allSettled(
                ASSETS.map(asset => 
                    cache.add(asset).catch(err => console.warn('[ServiceWorker] Asset failed to cache:', asset))
                )
            );
        }).then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys().then((keyList) => {
            return Promise.all(
                keyList.map((key) => {
                    if (key !== CACHE_NAME) {
                        console.log('[ServiceWorker] Removing stale cache:', key);
                        return caches.delete(key);
                    }
                })
            );
        }).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (e) => {
    // Never cache non-GET requests
    if (e.request.method !== 'GET') return;
    if (!e.request.url.startsWith('http')) return;

    // NEVER cache sensitive authentication and API endpoints
    if (e.request.url.includes('/api/')) {
        return; // Pass through directly to network
    }

    e.respondWith(
        fetch(e.request)
            .then((networkResponse) => {
                if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
                    const responseToCache = networkResponse.clone();
                    caches.open(CACHE_NAME).then((cache) => {
                        cache.put(e.request, responseToCache);
                    });
                }
                return networkResponse;
            })
            .catch(() => {
                return caches.match(e.request).then((cachedResponse) => {
                    if (cachedResponse) {
                        return cachedResponse;
                    }
                    const acceptHeader = e.request.headers.get('accept');
                    if (acceptHeader && acceptHeader.includes('text/html')) {
                        return caches.match('./login.html');
                    }
                });
            })
    );
});
