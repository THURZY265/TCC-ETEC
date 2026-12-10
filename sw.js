/* Guarda os arquivos do caixa no aparelho para abrir mesmo sem internet.
   Ao publicar uma versão nova, troque o número da VERSAO. */
const VERSAO = 'caixa-tcc-aovivo-v1';
const ARQUIVOS = ['./', 'index.html', 'app.js', 'config.js', 'manifest.webmanifest', 'vendor/qrcode.js', 'vendor/xlsx.full.min.js',
  'fonts/archivo-latin-400-normal.woff2', 'fonts/archivo-latin-600-normal.woff2', 'fonts/archivo-latin-800-normal.woff2',
  'fonts/archivo-latin-900-normal.woff2', 'fonts/permanent-marker-latin-400-normal.woff2',
  'icons/icone-180.png', 'icons/icone-192.png', 'icons/icone-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(VERSAO).then(c => c.addAll(ARQUIVOS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSAO).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // Abre na hora com a cópia guardada (rápido mesmo com internet ruim) e atualiza por trás.
  e.respondWith(caches.match(req, {ignoreSearch: true}).then(guardado => {
    const daRede = fetch(req).then(r => { if (r.ok) { const c = r.clone(); caches.open(VERSAO).then(k => k.put(req, c)); } return r; })
      .catch(() => guardado || caches.match('index.html'));
    return guardado || daRede;
  }));
});
