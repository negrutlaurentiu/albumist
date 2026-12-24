// A local stand-in for GitHub Pages serving the layout publish_site.sh publishes: site/ at /albumist/ and mobile/app/ at
// /albumist/app/, with __BUILD__ in sw.js replaced by a build id. Like Pages it serves files only (no directory
// listing, no POST), redirects a folder without its slash, and sends Cache-Control: max-age=600. Every request is
// logged, and the server can be stopped and started again on the same port (the "offline" part of a walk).
// With `gallery` (tests/fakes/gallery.mjs) it also answers the Android app's /gallery/ addresses and the fake bridge.
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp', '.jpg': 'image/jpeg',
};

export function pagesServer(repo, { build = 'e2e1', gallery = null } = {}) {
  const mounts = [['/albumist/app/', join(repo, 'mobile', 'app')], ['/albumist/', join(repo, 'site')]];
  const log = [];
  let server = null;
  let port = 0;
  const state = { build };

  function resolve(pathname) {
    for (const [prefix, root] of mounts) {
      if (!pathname.startsWith(prefix)) continue;
      const rel = decodeURIComponent(pathname.slice(prefix.length));
      const full = normalize(join(root, rel));
      if (full !== root && !full.startsWith(root + sep)) return { status: 400 };
      if (prefix === '/albumist/' && (rel === 'app' || rel.startsWith('app/'))) return { status: 404 };
      if (!existsSync(full)) return { status: 404 };
      if (statSync(full).isDirectory()) {
        if (!pathname.endsWith('/')) return { status: 301, location: pathname + '/' };
        const index = join(full, 'index.html');
        return existsSync(index) ? { status: 200, file: index } : { status: 404 };
      }
      return { status: 200, file: full };
    }
    if (pathname === '/albumist') return { status: 301, location: '/albumist/' };
    return { status: 404 };
  }

  function handle(req, res) {
    const url = new URL(req.url, 'http://local');
    log.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('method not allowed');
      return;
    }
    const photo = gallery && gallery.respond(url.pathname);
    if (photo) {
      res.writeHead(photo.status, photo.headers);
      res.end(photo.body);
      return;
    }
    const r = resolve(url.pathname);
    if (r.status !== 200) {
      res.writeHead(r.status, r.location ? { Location: r.location } : { 'Content-Type': 'text/plain' });
      res.end(r.status === 301 ? '' : String(r.status));
      return;
    }
    let body = readFileSync(r.file);
    if (r.file.endsWith(join('mobile', 'app', 'sw.js'))) body = Buffer.from(body.toString('utf8').replaceAll('__BUILD__', state.build));
    res.writeHead(200, { 'Content-Type': MIME[extname(r.file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'max-age=600' });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  return {
    log,
    state,
    get port() { return port; },
    get origin() { return `http://127.0.0.1:${port}`; },
    start() {
      return new Promise((resolve, reject) => {
        server = http.createServer(handle);
        server.on('error', reject);
        server.listen(port, '127.0.0.1', () => { port = server.address().port; resolve(port); });
      });
    },
    stop() {
      return new Promise((resolve) => {
        if (!server) { resolve(); return; }
        server.closeAllConnections();
        server.close(() => { server = null; resolve(); });
      });
    },
  };
}
