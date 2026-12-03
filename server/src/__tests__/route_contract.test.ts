import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sessionFetch } from './localSessionHeader.js';

// Isolated temp directories BEFORE importing server modules.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-contract-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
process.env.NODE_ENV = 'test';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WEB_SRC = path.join(REPO_ROOT, 'web', 'src');

interface RouterLayer {
  name?: string;
  rawPath?: unknown;
  route?: { path: unknown; _handlesMethod(method: string): boolean };
  handle?: { stack?: RouterLayer[] };
}

interface RouteEntry {
  segments: string[];
  handles(method: string): boolean;
}

/** A web path segment built from a ${...} expression: matches any route segment. */
const ANY_SEGMENT = '\u0000';
/** Stand-in for one ${...} expression inside a web literal. */
const TEMPLATE = '\u0001';

function splitPath(p: string): string[] {
  return p.split('/').filter(Boolean);
}

function stringPaths(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw.flat(Infinity) : [raw];
  return list.filter((p): p is string => typeof p === 'string');
}

/** Lists every route Express 5 has registered (mount prefix + route path), up to the JSON 404 guard. */
function collectRoutes(stack: RouterLayer[], prefix: string[] = [], out: RouteEntry[] = [], topLevel = true): RouteEntry[] {
  for (const layer of stack) {
    // Everything after the JSON 404 guard is the SPA fallback, which must not count as a route.
    if (topLevel && layer.name === 'apiNotFound') break;
    if (layer.route) {
      const route = layer.route;
      for (const p of stringPaths(route.path)) {
        out.push({ segments: [...prefix, ...splitPath(p)], handles: (m) => route._handlesMethod(m) });
      }
    } else if (Array.isArray(layer.handle?.stack)) {
      for (const p of stringPaths(layer.rawPath)) collectRoutes(layer.handle!.stack!, [...prefix, ...splitPath(p)], out, false);
    }
  }
  return out;
}

function segmentsMatch(web: string[], route: string[]): boolean {
  if (web.length !== route.length) return false;
  return route.every((rs, i) => web[i] === ANY_SEGMENT || rs.startsWith(':') || rs.toLowerCase() === web[i].toLowerCase());
}

function routeExists(routes: RouteEntry[], method: string, reqPath: string): boolean {
  const web = splitPath(reqPath).map((s) => (s.includes(TEMPLATE) ? ANY_SEGMENT : s));
  return routes.some((r) => segmentsMatch(web, r.segments) && r.handles(method));
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

interface WebCall {
  file: string;
  raw: string;
  path: string;
  method: string | null;
}

/** Every '/api/...' string or template literal in web/src; ${...} parts become wildcard path segments. */
function collectWebApiCalls(): WebCall[] {
  const calls: WebCall[] = [];
  const literal = /(['"`])(\/api\/[^'"`\s]*)\1/g;
  for (const file of listSourceFiles(WEB_SRC)) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(literal)) {
      const raw = m[2];
      let p = raw.replace(/\$\{[^}]*\}/g, TEMPLATE).split('?')[0].split('#')[0];
      // `${qs}` glued to the end of a literal segment is a query-string suffix, not part of the path.
      p = p.replace(new RegExp(`([^/${TEMPLATE}])${TEMPLATE}+$`), '$1');
      // A literal that is concatenated with an id (`'/api/hub/thumb/' + id`) ends in a slash.
      if (p.endsWith('/')) p += TEMPLATE;
      // Method only when the options object directly follows the literal: apiFetch('/api/...', { method: 'POST' ...
      const tail = src.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 80);
      const method = tail.match(/^\s*,\s*\{\s*method:\s*['"](\w+)['"]/)?.[1]?.toUpperCase() ?? null;
      calls.push({ file: path.relative(REPO_ROOT, file).replace(/\\/g, '/'), raw, path: p, method });
    }
  }
  return calls;
}

describe('Web to server route contract (ENG-6 / COR-36)', () => {
  let indexMod: typeof import('../index.js');
  let app: ReturnType<typeof import('../index.js')['createApp']>;
  let server: http.Server;
  let port = 0;

  before(async () => {
    indexMod = await import('../index.js');
    app = indexMod.createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      (await import('../db.js')).getDb().close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('every /api path the web client calls resolves to a server route', { skip: !fs.existsSync(WEB_SRC) }, () => {
    const routes = collectRoutes((app as any).router.stack as RouterLayer[]);
    assert.ok(routes.length > 100, `expected to list the server's routes, found ${routes.length}`);
    const calls = collectWebApiCalls();
    assert.ok(calls.length > 50, `expected to find the web client's API calls, found ${calls.length}`);
    const missing = calls.filter((c) => {
      const methods = c.method ? [c.method] : ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
      return !methods.some((m) => routeExists(routes, m, c.path));
    });
    assert.deepEqual(
      missing.map((c) => `${c.method ?? 'ANY'} ${c.raw} (${c.file})`),
      [],
      'web/src calls API routes the server does not define'
    );
  });

  it('the contract walker rejects a path no router defines', () => {
    const routes = collectRoutes((app as any).router.stack as RouterLayer[]);
    assert.equal(routeExists(routes, 'POST', '/api/hub/download/grab'), true);
    assert.equal(routeExists(routes, 'GET', '/api/hub/download/grab'), false, 'method is checked');
    assert.equal(routeExists(routes, 'POST', '/api/hub/download/torrent'), false);
    assert.equal(routeExists(routes, 'GET', '/api/hub/health'), true);
    assert.equal(routeExists(routes, 'POST', `/api/hub/peer/removals/${TEMPLATE}/approve`), true);
    assert.equal(routeExists(routes, 'POST', `/api/hub/peer/removals/${TEMPLATE}/${TEMPLATE}`), true);
  });

  it('unknown /api, /torznab and /mcp paths get a JSON 404 instead of index.html', async () => {
    for (const [method, p] of [
      ['GET', '/api/hub/definitely-not-a-route'],
      ['GET', '/API/HUB/NOPE'],
      ['POST', '/api/hub/download/torrent'],
      ['GET', '/torznab/nope/nope'],
      ['GET', '/mcp/nope'],
    ]) {
      const res = await sessionFetch(`http://127.0.0.1:${port}${p}`, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(res.status, 404, `${method} ${p}`);
      assert.match(res.headers.get('content-type') || '', /application\/json/, `${method} ${p}`);
      assert.equal((await res.json()).error, 'Unknown API route');
    }
    assert.equal(indexMod.isApiNamespacePath('/apiary'), false);
    assert.equal(indexMod.isApiNamespacePath('/library/movies'), false);
  });
});
