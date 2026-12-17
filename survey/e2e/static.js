// Serveur de test : fichiers de survey/src + proxy /api vers le backend local (même origine : pas de CORS). Écrit sa propre config.js.
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '../src');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2' };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    const p = http.request({ host: '127.0.0.1', port: 8081, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    p.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(p); return;
  }
  if (u.pathname === '/js/config.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end("window.SURVEY_API_BASE = '/api/v1/survey';"); return; }
  let f = path.join(ROOT, u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end('nf'); return; }
  let body = fs.readFileSync(f);
  if (f.endsWith('sw.js')) body = Buffer.from(body.toString().replace(/__BUILD_ID__/g, 'e2e'));
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(body);
}).listen(8090, () => console.log('static ready'));
