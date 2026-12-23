/* SURGEファイナンス アプリ版 Service Worker
   方針: HTMLは network-first（常に最新を取り、取れない時だけキャッシュ）。
   アイコン/manifestは stale-while-revalidate（即表示しつつ裏で更新）。
   finance-app.html 以外のページ・APIには一切触らない。 */
'use strict';

var CACHE = 'surge-finance-app-v1';
var PRECACHE = [
  'img/finance-icon-192.png',
  'img/finance-icon-512.png',
  'finance-app.webmanifest'
];

self.addEventListener('install', function (event) {
  // 新しい版が来たら待たずに有効化する
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // 1つ失敗してもインストール自体は止めない
      return Promise.all(PRECACHE.map(function (url) {
        return cache.add(url).catch(function () {});
      }));
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return key === CACHE ? null : caches.delete(key);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

function isAppHtml(url) {
  return url.pathname.endsWith('/finance-app.html') || url.pathname.endsWith('/finance-app');
}
function isAppAsset(url) {
  return url.pathname.endsWith('/img/finance-icon-192.png') ||
         url.pathname.endsWith('/img/finance-icon-512.png') ||
         url.pathname.endsWith('/finance-app.webmanifest');
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return; // API等は素通し

  if (isAppHtml(url)) {
    // HTML: 常にネットワークから最新版（HTTPキャッシュも迂回）。
    // オフライン等で取れない時だけ、最後に取れた版を表示する。
    event.respondWith(
      fetch(req.url, { cache: 'no-store', credentials: 'same-origin' }).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) {
            cache.put('finance-app.html', copy);
          }).catch(function () {});
        }
        return res;
      }).catch(function () {
        return caches.match('finance-app.html', { ignoreSearch: true });
      })
    );
    return;
  }

  if (isAppAsset(url)) {
    // アイコン/manifest: キャッシュで即表示し、裏で新しい版に差し替える
    event.respondWith(
      caches.open(CACHE).then(function (cache) {
        return cache.match(req, { ignoreSearch: true }).then(function (cached) {
          var network = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
            .then(function (res) {
              if (res && res.ok) cache.put(req, res.clone());
              return res;
            })
            .catch(function () { return cached; });
          return cached || network;
        });
      })
    );
    return;
  }
  // それ以外（他ページ・画像・JSON等）は素通し
});
