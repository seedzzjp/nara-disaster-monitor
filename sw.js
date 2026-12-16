/* =========================================================
 * Service Worker — アプリシェルキャッシュ / オフライン耐性
 * - アプリシェル: network-first（オフライン時はキャッシュから起動）/ Leaflet CDN: stale-while-revalidate
 * - 地図タイル: cache-first（上限件数でトリム）
 * - data.json / raw.githubusercontent.com / 外部API: network-only（キャッシュせず常に最新取得）
 * ※ バージョン更新時は CACHE_VERSION を変更すること
 * ========================================================= */
const CACHE_VERSION = 'v4.3.1-phase4';
const SHELL_CACHE = `shell-${CACHE_VERSION}`;
const TILE_CACHE = `tiles-${CACHE_VERSION}`;
const TILE_LIMIT = 600;

const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/config.js',
  './js/mockData.js',
  './js/maps.js',
  './js/charts.js',
  './js/realtime.js',
  './js/app.js',
  './assets/rivers_nara.geojson',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
];

const TILE_HOSTS = ['cyberjapandata.gsi.go.jp', 'basemaps.cartocdn.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      // 1件失敗しても全体が失敗しないよう個別に追加
      await Promise.all(APP_SHELL.map((url) =>
        cache.add(new Request(url, { cache: 'reload' })).catch((e) => console.warn('[SW] cache miss', url, e))
      ));
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => ![SHELL_CACHE, TILE_CACHE].includes(k)).map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

async function trimCache(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length > max) {
    await Promise.all(keys.slice(0, keys.length - max).map((k) => cache.delete(k)));
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  const network = fetch(request).then((res) => {
    if (res && (res.ok || res.type === 'opaque')) cache.put(request, res.clone());
    return res;
  }).catch(() => null);
  return cached || (await network) || (await cache.match('./index.html')) || Response.error();
}

async function tileCacheFirst(request) {
  const cache = await caches.open(TILE_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (res && (res.ok || res.type === 'opaque')) {
      cache.put(request, res.clone());
      trimCache(TILE_CACHE, TILE_LIMIT);
    }
    return res;
  } catch (e) {
    return Response.error();
  }
}

async function networkFirst(request) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(request);
    if (res && res.ok) cache.put(request, res.clone());
    return res;
  } catch (e) {
    const cached = await cache.match(request);
    return cached || Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (TILE_HOSTS.some((h) => url.hostname.endsWith(h))) {
    event.respondWith(tileCacheFirst(req));
    return;
  }
  // data.json / raw.githubusercontent.com / 外部API は一切キャッシュせず network-only で素通りさせる
  if (
    url.hostname === 'raw.githubusercontent.com'
    || (url.origin === self.location.origin && (url.pathname.includes('/data/') || url.pathname.endsWith('/data.json')))
  ) {
    return;
  }
  // アプリシェル：同一オリジンは network-first（更新を即反映・オフライン時はキャッシュ）
  if (url.origin === self.location.origin) {
    event.respondWith(shellNetworkFirst(req));
    return;
  }
  // Leaflet CDN は stale-while-revalidate
  if (url.hostname === 'unpkg.com') {
    event.respondWith(staleWhileRevalidate(req));
  }
});

async function shellNetworkFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(request, { cache: 'no-cache' });
    if (res && res.ok) cache.put(request, res.clone());
    return res;
  } catch (e) {
    // ?demo=xxx などクエリ付きでもシェルを返す
    return (await cache.match(request, { ignoreSearch: true }))
      || (request.mode === 'navigate' ? await cache.match('./index.html') : null)
      || Response.error();
  }
}
