// SEN GP Survey : service worker (phase 1).
// Il met en cache uniquement la coquille statique de l'application (pages, scripts, styles, icônes).
// Il ne met JAMAIS en cache l'API ni une requête autre que GET ni une autre origine : aucune donnée
// d'enquête ou de compte n'est conservée ici. La collecte hors ligne (IndexedDB chiffrée) est gérée par js/offline.js, pas par le service worker.
const CACHE_NAME = 'survey-__BUILD_ID__';

const SHELL = [
  './',
  'index.html',
  'connexion.html',
  'changer-mot-de-passe.html',
  'enqueteur.html',
  'supervision.html',
  'admin.html',
  'manifest.json',
  'css/survey.css',
  'js/config.js',
  'js/session.js',
  'js/api.js',
  'js/guard.js',
  'js/index.js',
  'js/connexion.js',
  'js/changer.js',
  'js/comptes.js',
  'js/engine.js',
  'js/flow.js',
  'js/entretien.js',
  'js/counters.js',
  'js/tableau.js',
  'js/offline.js',
  'entretien.html',
  'fonts/inter-latin-wght-normal.woff2',
  'js/pwa.js',
  'comptes.html',
  'css/admin.css',
  'js/dashboard.js',
  'js/admin.js',
  'js/shell.js',
  'campagnes.html',
  'js/campaigns.js',
  'js/campagnes.js',
  'nouvel-enqueteur.html',
  'profil-enqueteur.html',
  'js/investigators.js',
  'js/enqueteurs.js',
  'js/nouvel-enqueteur.js',
  'js/profil-enqueteur.js',
  'superviseurs.html',
  'nouveau-superviseur.html',
  'profil-superviseur.html',
  'js/supervisors.js',
  'js/superviseurs.js',
  'js/nouveau-superviseur.js',
  'js/profil-superviseur.js',
  'detail-campagne.html',
  'js/detail-campagne.js',
  'js/pilotage.js',
  'controle.html',
  'js/controle.js',
  'resultats.html',
  'js/resultats.js',
  'activer.html',
  'js/activer.js',
  'mot-de-passe-oublie.html',
  'js/mot-de-passe-oublie.js',
  'securite.html',
  'js/securite.js',
  'notifications.html',
  'js/notifications.js',
  'import-comptes.html',
  'js/import-comptes.js',
  'questionnaires.html',
  'js/questionnaires.js',
  'editeur-questionnaire.html',
  'js/editeur-questionnaire.js',
  'conformite.html',
  'js/conformite.js',
  'js/avancement.js',
  'nouvelle-campagne.html',
  'js/nouvelle-campagne.js',
  'img/icons.svg',
  'img/sidebar-illustration.svg',
  'img/logo-officiel-sengp.webp',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // l'API est sur une autre origine : jamais interceptée
  if (url.pathname.includes('/api/')) return;
  // Réseau d'abord, cache en secours.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || (req.mode === 'navigate' ? caches.match('connexion.html') : undefined)))
  );
});
