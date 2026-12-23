// Piton — service worker : hors ligne + réception des captures partagées (Android).
const VERSION = 'piton-v21';
const SHELL = [
  './', './index.html', './css/style.css', './manifest.webmanifest',
  './js/app.js', './js/engine.js', './js/plan.js', './js/stats.js', './js/books.js', './js/scores.js', './js/backup.js', './js/parser.js', './js/db.js', './js/ocr.js',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png', './icons/logo-mark-128.png', './icons/wordmark.png', './icons/favicon-32.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((k) => k !== VERSION && k !== 'piton-share' && k !== 'piton-ocr').map((k) => caches.delete(k)),
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  // Feuille de partage Android -> on garde les images et on ouvre le scanner.
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      const form = await e.request.formData();
      const cache = await caches.open('piton-share');
      let i = 0;
      for (const f of form.getAll('images')) {
        if (f && f.type && f.type.startsWith('image/')) {
          await cache.put(`./shared/${Date.now()}-${i++}`, new Response(f, { headers: { 'content-type': f.type } }));
        }
      }
      return Response.redirect('./#/scan?shared=1', 303);
    })());
    return;
  }
  if (e.request.method !== 'GET') return;

  // Moteur OCR (CDN) : mis en cache après le premier chargement pour fonctionner hors ligne.
  if (url.hostname === 'cdn.jsdelivr.net' || url.hostname.endsWith('tessdata.projectnaptha.com')) {
    e.respondWith(caches.open('piton-ocr').then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) c.put(e.request, res.clone());
      return res;
    }));
    return;
  }

  if (url.origin !== location.origin) return;
  // Réseau d'abord (mises à jour), cache en secours (hors ligne).
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) caches.open(VERSION).then((c) => c.put(e.request, res.clone()));
    return res;
  }).catch(() => caches.match(e.request).then((r) => r || caches.match('./index.html'))));
});

// ---------------- Notifications ----------------
// Le serveur envoie un simple « réveil » ; on va chercher les messages chez lui.
function readSettings() {
  return new Promise((resolve) => {
    const req = indexedDB.open('piton');
    req.onerror = () => resolve({});
    req.onsuccess = () => {
      try {
        const get = req.result.transaction('kv', 'readonly').objectStore('kv').get('state');
        get.onsuccess = () => resolve(get.result?.settings || {});
        get.onerror = () => resolve({});
      } catch { resolve({}); }
    };
  });
}

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let messages = [];
    try {
      const s = await readSettings();
      const res = await fetch(`${String(s.pushServer || '').replace(/\/+$/, '')}/inbox`, { headers: { 'x-piton-token': s.pushToken || '' } });
      messages = (await res.json()).messages || [];
    } catch { /* hors ligne : message générique ci-dessous */ }
    if (!messages.length) messages = [{ title: 'Piton', body: 'Du nouveau sur un de tes paris. Ouvre Piton.', url: './', tag: 'piton' }];
    await Promise.all(messages.map((m) => self.registration.showNotification(m.title, {
      body: m.body, tag: m.tag, icon: './icons/icon-192.png', badge: './icons/favicon-32.png', data: { url: m.url || './' },
    })));
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const win = list[0];
    if (win) return win.navigate(url).then((w) => (w || win).focus()).catch(() => win.focus());
    return self.clients.openWindow(url);
  }));
});
