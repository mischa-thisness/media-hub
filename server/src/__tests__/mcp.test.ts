import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { withLocalSession } from './localSessionHeader.js';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-mcp-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Movies'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'TV'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Books'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Legacy'), { recursive: true });
fs.mkdirSync(path.join(DOWNLOADS_DIR, 'tor'), { recursive: true });

// Plant synthetic secrets to verify strict redaction in config & resource outputs
const FAKE_TMDB_SECRET = 'tmdb_synthetic_secret_value_99887766';
const FAKE_PROWLARR_SECRET = 'prowlarr_synthetic_secret_value_55443322';
const FAKE_REMOTE_TOKEN = 'mcp_bearer_synthetic_token_aabbccddeeff';

fs.writeFileSync(
  path.join(DATA_DIR, 'secrets.json'),
  JSON.stringify({
    tmdbApiKey: FAKE_TMDB_SECRET,
    prowlarrApiKey: FAKE_PROWLARR_SECRET,
    agentRemoteToken: FAKE_REMOTE_TOKEN,
  }),
  'utf8'
);

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.MEDIAHUB_MCP_ENABLED = '';
process.env.NODE_ENV = 'test';

function rawRequest(opts: {
  port: number;
  method?: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const hdrs: Record<string, string | number> = withLocalSession({ ...(opts.headers || {}) });
    if (opts.body !== undefined && !('Content-Length' in hdrs) && !('content-length' in hdrs)) {
      hdrs['Content-Length'] = Buffer.byteLength(opts.body, 'utf8');
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method || 'GET',
        path: opts.reqPath,
        headers: hdrs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function mcpRpc(port: number, payload: any, headers: Record<string, string> = {}) {
  return rawRequest({
    port,
    method: 'POST',
    reqPath: '/mcp',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

describe('MediaHub Embedded MCP, OpenAPI 3.1, SSE & Security Guardrails Suite', () => {
  let dbMod: typeof import('../db.js');
  let indexMod: typeof import('../index.js');
  let playerMod: typeof import('../player.js');

  let server: http.Server;
  let port = 0;

  before(async () => {
    dbMod = await import('../db.js');
    playerMod = await import('../player.js');
    indexMod = await import('../index.js');

    const db = dbMod.getDb();
    const moviePath = path.join(MEDIA_DIR, 'Movies', 'Blade Runner 2049 (2017).mkv');
    const adultPath = path.join(MEDIA_DIR, 'Legacy', 'blocked_item.mp4');
    fs.writeFileSync(moviePath, 'fake-movie-data');
    fs.writeFileSync(adultPath, 'fake-blocked-data');

    const insertItem = db.prepare(`
      INSERT INTO media_items (id, category, title, sort_title, subtitle, year, overview, rating, genres_json, file_path, duration_sec, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertItem.run(
      'mov_br2049',
      'movie',
      'Blade Runner 2049',
      'blade runner 2049',
      '4K UHD · HEVC · TrueHD',
      '2017',
      'Young Blade Runner K discovers a long-buried secret.',
      8.1,
      JSON.stringify(['Science Fiction', 'Drama']),
      moviePath,
      9840,
      1000
    );
    insertItem.run(
      'adult_secret_1',
      'adult',
      'Private Secret Scene',
      'private secret scene',
      'Private',
      '2025',
      'Should never leak to MCP',
      null,
      '[]',
      adultPath,
      1200,
      2000
    );

    db.prepare(`INSERT INTO imdb_ratings (imdb_id, rating, votes) VALUES ('tt1856101', 8.0, 680000)`).run();
    db.prepare(
      `INSERT INTO ai_cache (cache_key, payload_json, updated_at) VALUES (?, ?, ?)`
    ).run(
      'title:movie:blade runner 2049:2017',
      JSON.stringify({
        model: 'gemini-4-neon-xhigh',
        generatedAt: Date.now(),
        verdict: 'Essential Watch',
        headline: 'Reference 4K HDR sci-fi cinema.',
        scoreSummary: 'Critically acclaimed across IMDb and Metacritic.',
        pros: ['Deakins cinematography'],
        caveats: ['Deliberate 164-minute runtime'],
        viewingAdvice: 'Watch in 4K HDR with Atmos/Sonos Cinema Mode.',
        tasteFit: 'Strong sci-fi fit.',
        recommendations: [],
      }),
      Date.now()
    );

    const app = indexMod.createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('handles MCP initialize, protocol versions 2024-11-05..2026-01-26, notifications/initialized (202), and ping', async () => {
    for (const ver of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-01-26']) {
      const r = await mcpRpc(port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: ver } });
      assert.equal(r.status, 200);
      assert.equal(r.headers['cache-control'], 'no-store');
      const body = JSON.parse(r.body);
      assert.equal(body.result.protocolVersion, ver);
      assert.equal(body.result.serverInfo.name, 'media-hub');
    }

    const notif = await mcpRpc(port, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    assert.equal(notif.status, 202);
    assert.equal(notif.body, '');

    const ping = await mcpRpc(port, { jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.equal(ping.status, 200);
    assert.deepEqual(JSON.parse(ping.body).result, {});
  });

  it('lists all 12 annotated tools, 5 resources, and 4 prompts', async () => {
    const toolsRes = await mcpRpc(port, { jsonrpc: '2.0', id: 10, method: 'tools/list' });
    assert.equal(toolsRes.status, 200);
    const tools = JSON.parse(toolsRes.body).result.tools;
    assert.equal(tools.length, 12);
    const expectedTools = [
      'mediahub_status',
      'mediahub_library_search',
      'mediahub_discover',
      'mediahub_item_details',
      'mediahub_watchlist',
      'mediahub_playback',
      'mediahub_downloads',
      'mediahub_library_ops',
      'mediahub_ai_dossier',
      'mediahub_cinema_mode',
      'mediahub_collections',
      'mediahub_config',
    ];
    for (const name of expectedTools) {
      const t = tools.find((x: any) => x.name === name);
      assert.ok(t, `Missing tool ${name}`);
      assert.equal(typeof t.annotations?.readOnlyHint, 'boolean');
      assert.equal(typeof t.annotations?.destructiveHint, 'boolean');
      assert.equal(typeof t.annotations?.idempotentHint, 'boolean');
      assert.equal(typeof t.annotations?.openWorldHint, 'boolean');
    }

    const resList = await mcpRpc(port, { jsonrpc: '2.0', id: 11, method: 'resources/list' });
    const resources = JSON.parse(resList.body).result.resources;
    assert.equal(resources.length, 5);
    assert.deepEqual(
      resources.map((r: any) => r.uri),
      ['mediahub://status', 'mediahub://library', 'mediahub://playback', 'mediahub://downloads', 'mediahub://config']
    );

    const promptsList = await mcpRpc(port, { jsonrpc: '2.0', id: 12, method: 'prompts/list' });
    const prompts = JSON.parse(promptsList.body).result.prompts;
    assert.equal(prompts.length, 4);
    assert.deepEqual(
      prompts.map((p: any) => p.name),
      ['recommend-tonight', 'organize-and-subtitle', 'build-weekend-watchlist', 'diagnose-media-stack']
    );

    const promptGet = await mcpRpc(port, {
      jsonrpc: '2.0',
      id: 13,
      method: 'prompts/get',
      params: { name: 'recommend-tonight', arguments: { mood: 'cyberpunk' } },
    });
    assert.equal(promptGet.status, 200);
    assert.match(JSON.parse(promptGet.body).result.messages[0].content.text, /cyberpunk/);
  });

  it('enforces strict SFW boundary and secret redaction across tools and resources', async () => {
    // mediahub://config must NEVER contain any raw secrets
    const cfgResource = await mcpRpc(port, {
      jsonrpc: '2.0',
      id: 20,
      method: 'resources/read',
      params: { uri: 'mediahub://config' },
    });
    assert.equal(cfgResource.status, 200);
    assert.ok(!cfgResource.body.includes(FAKE_TMDB_SECRET), 'TMDB key leaked!');
    assert.ok(!cfgResource.body.includes(FAKE_PROWLARR_SECRET), 'Prowlarr key leaked!');
    assert.ok(!cfgResource.body.includes(FAKE_REMOTE_TOKEN), 'Remote bearer token leaked!');
    const cfgJson = JSON.parse(JSON.parse(cfgResource.body).result.contents[0].text);
    assert.equal(cfgJson.sfw_only, true);
    assert.equal(cfgJson.secrets.tmdbApiKey, '***REDACTED***');

    // mediahub_library_search must never return legacy adult rows and must block category="adult"
    const searchAll = await mcpRpc(port, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'mediahub_library_search', arguments: { query: '' } },
    });
    const searchPayload = JSON.parse(searchAll.body).result.structuredContent;
    assert.equal(searchPayload.count, 1);
    assert.equal(searchPayload.items[0].id, 'mov_br2049');
    assert.ok(!searchAll.body.includes('adult_secret_1'));

    const searchAdult = await mcpRpc(port, {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'mediahub_library_search', arguments: { category: 'adult' } },
    });
    assert.equal(JSON.parse(searchAdult.body).result.isError, true);
    assert.equal(JSON.parse(searchAdult.body).result.structuredContent.error, 'unsupported_category');

    // mediahub_item_details, watchlist mark_watched, playback play, pixel_push must all block legacy adult_secret_1
    for (const [toolName, toolArgs] of [
      ['mediahub_item_details', { item_id: 'adult_secret_1' }],
      ['mediahub_watchlist', { action: 'mark_watched', item_id: 'adult_secret_1' }],
      ['mediahub_playback', { action: 'play', item_id: 'adult_secret_1' }],
      ['mediahub_cinema_mode', { action: 'pixel_push', item_id: 'adult_secret_1' }],
      ['mediahub_downloads', { action: 'add', media_type: 'adult', magnet_url: 'magnet:?xt=urn:btih:0000' }],
    ] as Array<[string, Record<string, any>]>) {
      const r = await mcpRpc(port, {
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: { name: toolName, arguments: toolArgs },
      });
      const res = JSON.parse(r.body).result;
      assert.equal(res.isError, true, `${toolName} should reject adult category`);
      assert.equal(res.structuredContent.error, 'unsupported_category', `${toolName} wrong error code`);
    }
  });

  it('executes real read/write workflows across library, IMDb local, watchlist, ratings, collections, AI cache, and downloads guardrails', async () => {
    // 1. Local IMDb discovery
    const imdbRes = await mcpRpc(port, {
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: { name: 'mediahub_discover', arguments: { source: 'imdb_local', query: 'tt1856101' } },
    });
    const imdbData = JSON.parse(imdbRes.body).result.structuredContent;
    assert.equal(imdbData.ok, true);
    assert.equal(imdbData.items.length, 1);
    assert.equal(imdbData.items[0].rating, 8.0);

    // 2. Watchlist + rating + watched state
    const wlAdd = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_watchlist',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', key: 'movie:335984', media_type: 'movie', title: 'Blade Runner 2049', year: '2017' }),
    });
    assert.equal(wlAdd.status, 200);
    assert.equal(JSON.parse(wlAdd.body).ok, true);

    const rateRes = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_watchlist',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'set_rating', key: 'mov_br2049', media_type: 'movie', title: 'Blade Runner 2049', stars: 5, note: 'Masterpiece' }),
    });
    assert.equal(rateRes.status, 200);

    const watchedRes = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_watchlist',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'mark_watched', item_id: 'mov_br2049' }),
    });
    assert.equal(watchedRes.status, 200);

    // 3. Collections CRUD
    const createCol = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_collections',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', name: '4K Sci-Fi Night', description: 'Reference HDR picks' }),
    });
    assert.equal(createCol.status, 200);
    const colId = JSON.parse(createCol.body).collection.id;
    assert.ok(colId.startsWith('col_'));

    const addItem = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_collections',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add_item', collection_id: colId, item_id: 'mov_br2049' }),
    });
    assert.equal(addItem.status, 200);
    assert.equal(JSON.parse(addItem.body).collection.items.length, 1);

    // 4. Item details reflects userRating & collection membership
    const detRes = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_item_details',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_id: 'mov_br2049' }),
    });
    assert.equal(detRes.status, 200);
    const det = JSON.parse(detRes.body);
    assert.equal(det.item.completed, true);
    assert.equal(det.userRating.stars, 5);
    assert.equal(det.collections.length, 1);
    assert.equal(det.collections[0].name, '4K Sci-Fi Night');

    // 5. AI Dossier cached lookup
    const aiRes = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_ai_dossier',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'title_dossier', item_id: 'mov_br2049', cached_only: true }),
    });
    assert.equal(aiRes.status, 200);
    assert.equal(JSON.parse(aiRes.body).synthesis.verdict, 'Essential Watch');

    // 6. Downloads destructive delete_data requires explicit confirm_delete_data=true
    const delGuard = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_downloads',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'remove', id: 99, delete_data: true }),
    });
    assert.equal(delGuard.status, 400);
    assert.equal(JSON.parse(delGuard.body).error, 'confirmation_required');
  });

  it('controls live mpv JSON IPC socket/pipe end-to-end (status, pause, seek, volume, subtitles)', async () => {
    const isWin = process.platform === 'win32';
    const ipcPath = isWin
      ? `\\\\.\\pipe\\mediahub-mpv-test-${process.pid}-${Date.now()}`
      : path.join('/tmp', `mediahub-mpv-test-${process.pid}-${Date.now()}.sock`);

    const state = {
      pause: false,
      'time-pos': 120,
      duration: 9840,
      volume: 80,
      mute: false,
      'media-title': 'Blade Runner 2049',
      path: path.join(MEDIA_DIR, 'Movies', 'Blade Runner 2049 (2017).mkv'),
      'sub-visibility': true,
      sid: 1,
      'track-list': [{ id: 1, type: 'sub', lang: 'eng', title: 'English', selected: true, external: false }],
    };

    const mockMpv = net.createServer((sock) => {
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const raw of lines) {
          if (!raw.trim()) continue;
          const msg = JSON.parse(raw);
          const [cmd, arg1, arg2] = msg.command;
          let data: any = null;
          if (cmd === 'get_property') {
            data = (state as any)[arg1] ?? null;
          } else if (cmd === 'set_property') {
            (state as any)[arg1] = arg2;
          } else if (cmd === 'cycle') {
            (state as any)[arg1] = !(state as any)[arg1];
          } else if (cmd === 'seek') {
            state['time-pos'] = arg2 === 'absolute' ? Number(arg1) : state['time-pos'] + Number(arg1);
          }
          sock.write(`${JSON.stringify({ request_id: msg.request_id, error: 'success', data })}\n`);
        }
      });
    });

    await new Promise<void>((resolve) => mockMpv.listen(ipcPath, () => resolve()));
    try {
      playerMod.registerExternalIpcPath('mov_br2049', ipcPath);

      const st = await rawRequest({ port, reqPath: '/api/v1/playback' });
      assert.equal(st.status, 200);
      const stJson = JSON.parse(st.body);
      assert.equal(stJson.active, true);
      assert.equal(stJson.state, 'playing');
      assert.equal(stJson.volume, 80);

      const pauseRes = await rawRequest({
        port,
        method: 'POST',
        reqPath: '/api/v1/tool/mediahub_playback',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pause' }),
      });
      assert.equal(JSON.parse(pauseRes.body).state, 'paused');
      assert.equal(state.pause, true);

      const seekRes = await rawRequest({
        port,
        method: 'POST',
        reqPath: '/api/v1/tool/mediahub_playback',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'seek', position_sec: 300 }),
      });
      assert.equal(JSON.parse(seekRes.body).positionSec, 300);
      assert.equal(state['time-pos'], 300);

      const volRes = await rawRequest({
        port,
        method: 'POST',
        reqPath: '/api/v1/tool/mediahub_playback',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'volume', volume: 55, mute: false }),
      });
      assert.equal(JSON.parse(volRes.body).volume, 55);
      assert.equal(state.volume, 55);
    } finally {
      await new Promise<void>((resolve) => mockMpv.close(() => resolve()));
      if (!isWin && fs.existsSync(ipcPath)) fs.unlinkSync(ipcPath);
    }
  });

  it('serves OpenAPI 3.1, /.well-known/agent.json, and live SSE /api/v1/events', async () => {
    const manifestRes = await rawRequest({ port, reqPath: '/.well-known/agent.json' });
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers['cache-control'], 'no-store');
    const manifest = JSON.parse(manifestRes.body);
    assert.equal(manifest.name, 'MediaHub');
    assert.equal(manifest.capabilities.tools.length, 12);
    assert.equal(manifest.guardrails.sfw_only, true);

    const openApiRes = await rawRequest({ port, reqPath: '/openapi.json' });
    assert.equal(openApiRes.status, 200);
    assert.equal(openApiRes.headers['cache-control'], 'no-store');
    const spec = JSON.parse(openApiRes.body);
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/mcp']);
    assert.ok(spec.paths['/api/v1/events']);
    assert.ok(spec.paths['/api/v1/tool/{name}']);
    assert.ok(spec.paths['/api/v1/tool/mediahub_status']);

    // Verify live SSE stream receives both initial "connected" and live mutation event!
    const receivedChunks = await new Promise<string>((resolve, reject) => {
      let acc = '';
      const req = http.get(
        { host: '127.0.0.1', port, path: '/api/v1/events' },
        (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(String(res.headers['content-type']), /text\/event-stream/);
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            acc += chunk;
            if (acc.includes('event: connected') && !acc.includes('SSE Live Col')) {
              // Trigger a live event while subscribed
              rawRequest({
                port,
                method: 'POST',
                reqPath: '/api/v1/tool/mediahub_collections',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'create', name: 'SSE Live Col' }),
              }).catch(reject);
            }
            if (acc.includes('event: collections') && acc.includes('SSE Live Col')) {
              req.destroy();
              resolve(acc);
            }
          });
        }
      );
      req.on('error', (err: any) => {
        if (acc.includes('SSE Live Col')) resolve(acc);
        else reject(err);
      });
    });
    assert.match(receivedChunks, /event: connected/);
    assert.match(receivedChunks, /event: collections/);
    assert.match(receivedChunks, /SSE Live Col/);
  });

  it('enforces Origin rejection (403), timing-safe Bearer auth, and agent_mcp_enabled kill switch (503)', async () => {
    // Browser Origin header must ALWAYS be rejected (even localhost!) on /mcp and /api/v1/tool/*
    const originMcp = await mcpRpc(
      port,
      { jsonrpc: '2.0', id: 40, method: 'ping' },
      { Origin: `http://localhost:${port}` }
    );
    assert.equal(originMcp.status, 403);
    assert.equal(JSON.parse(originMcp.body).error, 'browser_origin_forbidden');

    const originTool = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_status',
      headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` },
      body: '{}',
    });
    assert.equal(originTool.status, 403);
    assert.equal(JSON.parse(originTool.body).error, 'browser_origin_forbidden');

    // Wrong Bearer token must be rejected with 401
    const badBearer = await mcpRpc(
      port,
      { jsonrpc: '2.0', id: 41, method: 'ping' },
      { Authorization: 'Bearer wrong_token_value' }
    );
    assert.equal(badBearer.status, 401);

    // Valid Bearer token works even with non-local Host (remote LAN/Tailscale agent)
    const remoteAuthed = await mcpRpc(
      port,
      { jsonrpc: '2.0', id: 42, method: 'ping' },
      { Host: '100.64.0.20:3100', Authorization: `Bearer ${FAKE_REMOTE_TOKEN}` }
    );
    assert.equal(remoteAuthed.status, 200);
    assert.deepEqual(JSON.parse(remoteAuthed.body).result, {});

    // Unauthenticated non-local Host must be rejected with 403
    const remoteUnauthed = await mcpRpc(
      port,
      { jsonrpc: '2.0', id: 43, method: 'ping' },
      { Host: '100.64.0.20:3100' }
    );
    assert.equal(remoteUnauthed.status, 403);

    // Master kill switch: disable via mediahub_config -> subsequent /mcp returns 503 -> re-enable via /api/hub/settings
    const disableRes = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/v1/tool/mediahub_config',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'update', agent_mcp_enabled: false }),
    });
    assert.equal(disableRes.status, 200);

    const blockedMcp = await mcpRpc(port, { jsonrpc: '2.0', id: 44, method: 'ping' });
    assert.equal(blockedMcp.status, 503);
    assert.equal(JSON.parse(blockedMcp.body).error, 'agent_mcp_disabled');

    // Re-enable cleanly via local UI settings endpoint
    const reenable = await rawRequest({
      port,
      method: 'POST',
      reqPath: '/api/hub/settings',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentMcpEnabled: true }),
    });
    assert.equal(reenable.status, 200);
    assert.equal(JSON.parse(reenable.body).agentMcpEnabled, true);

    const backOnline = await mcpRpc(port, { jsonrpc: '2.0', id: 45, method: 'ping' });
    assert.equal(backOnline.status, 200);
  });
});
