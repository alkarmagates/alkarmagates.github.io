/* Alkarma Gates — keeps the page usable with no connection.
   The page itself, its styles, fonts, images and the bundled data sheet are
   stored on the phone the first time it opens. After that it opens offline. */
var CACHE = 'ag-shell-20261231w';
var IMG_CACHE = 'ag-images';
var ASSETS = [
  './',
  'index.html',
  'app.js',
  'styles.css',
  'data.csv',
  'favicon.svg',
  'manifest.webmanifest',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-192.png',
  'icon-maskable-512.png',
  'hero-800.jpg',
  'hero-1280.jpg',
  'cairo-arabic.woff2',
  'cairo-latin.woff2'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return Promise.all(ASSETS.map(function (url) {
        return cache.add(new Request(url, { cache: 'reload' })).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) {
        return k !== CACHE && k !== IMG_CACHE;
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

/* A page load: try the network for a few seconds, fall back to the stored page. */
function pageResponse(request, cache) {
  return cache.match('index.html', { ignoreSearch: true }).then(function (stored) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () {
        if (!done) { done = true; resolve(stored); }
      }, 3500);
      function finish(res) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res || stored);
      }
      fetch(request).then(function (res) {
        if (res && res.ok) cache.put('index.html', res.clone());
        finish(res);
      }).catch(function () { finish(stored); });
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;

  var url;
  try { url = new URL(request.url); } catch (e) { return; }

  if (request.mode === 'navigate') {
    event.respondWith(caches.open(CACHE).then(function (cache) {
      return pageResponse(request, cache);
    }));
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith(caches.open(CACHE).then(function (cache) {
      return cache.match(request, { ignoreSearch: true }).then(function (stored) {
        var network = fetch(request).then(function (res) {
          if (res && res.ok) cache.put(request, res.clone());
          return res;
        }).catch(function () { return stored; });
        return stored || network;
      });
    }));
    return;
  }

  /* The cover photo lives in the project's storage: keep a copy for offline. */
  if (url.pathname.indexOf('/storage/v1/object/') === 0) {
    event.respondWith(caches.open(IMG_CACHE).then(function (cache) {
      return cache.match(request).then(function (stored) {
        if (stored) return stored;
        return fetch(request).then(function (res) {
          if (res && (res.ok || res.type === 'opaque')) cache.put(request, res.clone());
          return res;
        });
      });
    }));
  }
});
