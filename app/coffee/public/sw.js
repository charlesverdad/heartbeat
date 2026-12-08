// Offline support. build.mjs fills in VERSION (a hash of every file) and PRECACHE, so each deploy is a new
// cache that installs in the background and takes over at once. Pages never reload themselves (see common.js).
const VERSION = '__VERSION__';
const PRECACHE = __PRECACHE__;
const CACHE = `hbcoffee-${VERSION}`;

self.addEventListener('install', (event) => {
	event.waitUntil(
		caches
			.open(CACHE)
			.then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' }))))
			.then(() => self.skipWaiting()),
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((k) => k.startsWith('hbcoffee-') && k !== CACHE).map((k) => caches.delete(k))))
			.then(() => self.clients.claim()),
	);
});

// Cache first: the app must work on patchy church Wi-Fi. Pages are cached under their clean URLs.
self.addEventListener('fetch', (event) => {
	const req = event.request;
	if (req.method !== 'GET') return;
	const url = new URL(req.url);
	if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return; // live data: always the network
	if (req.mode === 'navigate') {
		const path = url.pathname.replace(/\.html$/, '').replace(/\/index$/, '/');
		const page = path === '/' ? '/' : '/order'; // the iPad app at /, the phone page at /order and /<cart>
		event.respondWith(caches.match(page, { cacheName: CACHE }).then((hit) => hit ?? fetch(req)));
		return;
	}
	event.respondWith(caches.match(req, { cacheName: CACHE, ignoreSearch: true }).then((hit) => hit ?? fetch(req)));
});
