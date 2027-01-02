/* Alkarma Gates — keeps the page usable with no connection.
   The page itself, its styles, fonts, images and the bundled data sheet are
   stored on the phone the first time it opens. After that it opens offline. */
var CACHE = 'ag-shell-20270102c';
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
      /* An update only lands when the phone is really online and every file
         arrives in full. If any one of them fails, the whole new version is
         thrown away and the one already on the phone keeps working, so a weak
         connection can never leave a half-downloaded page behind. */
      if (self.navigator && self.navigator.onLine === false) {
        throw new Error('OFFLINE');
      }
      return Promise.all(ASSETS.map(function (url) {
        return fetch(new Request(url, { cache: 'reload' })).then(function (res) {
          if (!res || !res.ok) throw new Error('MISSING ' + url);
          return cache.put(url, res.clone());
        });
      })).then(function () {
        return self.skipWaiting();
      }, function (err) {
        return caches.delete(CACHE).then(function () { throw err; });
      });
    })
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

/* A page load: the stored copy is handed over at once so the first screen
   paints immediately, and the network copy is fetched quietly in the
   background to keep the stored one fresh. */
function pageResponse(request, cache, event) {
  return cache.match('index.html', { ignoreSearch: true }).then(function (stored) {
    var network = fetch(request).then(function (res) {
      if (res && res.ok) cache.put('index.html', res.clone());
      return res;
    });
    if (stored) {
      event.waitUntil(network.catch(function () {}));
      return stored;
    }
    return network.catch(function () {
      return new Response(
        '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<body style="font:16px/1.7 system-ui;padding:28px;text-align:center;background:#0a1018;color:#edf0ea">' +
        '<h1 style="font-size:18px">مفيش نت دلوقتي</h1>' +
        '<p>افتح الموقع مرة واحدة والنت شغال، وبعد كده هيفتح من الموبايل من غير نت.</p>' +
        '</body></html>',
        { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      );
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
      return pageResponse(request, cache, event);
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
        if (stored) { event.waitUntil(network.catch(function () {})); return stored; }
        return network;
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
