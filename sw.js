/* Guarda os arquivos do caixa no aparelho para abrir mesmo sem internet.
   Com internet, sempre busca a versão mais nova do site (assim as atualizações chegam sozinhas).
   Ao publicar uma versão nova, troque o número da VERSAO. */
const VERSAO = 'caixa-tcc-aovivo-v2';
const ARQUIVOS = ['./', 'index.html', 'app.js', 'config.js', 'manifest.webmanifest', 'vendor/qrcode.js', 'vendor/xlsx.full.min.js',
  'fonts/archivo-latin-400-normal.woff2', 'fonts/archivo-latin-600-normal.woff2', 'fonts/archivo-latin-800-normal.woff2',
  'fonts/archivo-latin-900-normal.woff2', 'fonts/permanent-marker-latin-400-normal.woff2',
  'icons/icone-180.png', 'icons/icone-192.png', 'icons/icone-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(VERSAO).then(c => c.addAll(ARQUIVOS.map(u => new Request(u, {cache: 'reload'})))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSAO).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  const fixo = /\/(vendor|fonts|icons)\//.test(new URL(req.url).pathname);
  if (fixo) { // bibliotecas, fontes e ícones não mudam: usa a cópia guardada
    e.respondWith(caches.match(req, {ignoreSearch: true}).then(g => g || fetch(req)));
    return;
  }
  // Páginas e código: tenta a internet (até 4 s); se não der, usa a cópia guardada
  e.respondWith(new Promise(resolve => {
    let feito = false;
    const usarCopia = () => caches.match(req, {ignoreSearch: true}).then(g => g || caches.match('index.html')).then(g => { if (!feito && g) { feito = true; resolve(g); } return g; });
    const t = setTimeout(usarCopia, 4000);
    fetch(req, {cache: 'no-store'}).then(r => {
      clearTimeout(t);
      if (r.ok) { const c = r.clone(); caches.open(VERSAO).then(k => k.put(req, c)); }
      if (!feito) { feito = true; resolve(r); }
    }).catch(() => { clearTimeout(t); usarCopia().then(g => { if (!feito) { feito = true; resolve(g || Response.error()); } }); });
  }));
});
