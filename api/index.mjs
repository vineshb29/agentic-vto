import { createCloudApp } from '../server/cloud-app.mjs';
import { loadAppConfig } from '../server/config.mjs';

let app;
// Vercel forwards unused rewrite parameters as query fields. Remove only its matching route capture.
export function normalizeVercelRoute(req) {
  const url = new URL(req.url, 'http://internal');
  const expected = decodeURIComponent(url.pathname).replace(/^[/]api[/]/, '');
  if (!url.pathname.startsWith('/api/')) return;
  const routeValue = value => Array.isArray(value) ? value.join('/') : value;
  if (req.query && routeValue(req.query.path) === expected) delete req.query.path;
  const paths = url.searchParams.getAll('path');
  if (paths.length === 1 && paths[0] === expected) {
    url.searchParams.delete('path');
    req.url = url.pathname + url.search;
  }
}
export default async function handler(req, res) {
  try {
    const config = loadAppConfig();
    if (config.VERCEL === '1') normalizeVercelRoute(req);
    app ||= createCloudApp({ config });
    return app(req, res);
  } catch {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify({ error: 'De VTO-omgeving is nog niet beschikbaar.' }));
  }
}
