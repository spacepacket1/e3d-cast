'use strict';

// Hosted MCP over streamable HTTP (spec 2025-06-18), JSON responses only, stateless.
//
//   POST /mcp            one JSON-RPC message (requests get application/json; notifications get 202)
//   GET|DELETE /mcp      405 (no server-initiated stream, no sessions)
//   GET /mcp/dl/<token>  temporary artifact download (token minted by cast_get_download_link)
//
// Auth: "Authorization: Bearer <OAuth access token>" (issued by src/oauth) or a raw Cast
// credit key (for Claude Code / Cursor style header config). Every request acts as exactly
// that caller; the server's own environment key is never used.

const { createServer } = require('./server');
const { createClient, redact } = require('./client');
const { forCaller: uploadsForCaller } = require('./uploads');
const { readBody, sendJson, createLimiter, CREDIT_KEY } = require('../oauth/handlers');

const DOWNLOAD_TTL_SECONDS = 15 * 60;
const ARTIFACT_ID = /^[a-z][a-z0-9_]{0,40}$/;
const JOB_ID = /^cast_job_[0-9a-f]{8,64}$/;
const FILE_EXT = { mp4: 'mp4', srt: 'srt', thumbnail: 'png', manifest: 'json', metadata: 'json', social_copy: 'json', transcript: 'txt' };
const CONTENT_TYPES = new Set(['video/mp4', 'application/x-subrip', 'image/png', 'application/json', 'text/plain']);

function createMcpHttp({ store, issuer, apiBaseUrl, limits = {}, fetchImpl, now = Date.now, uploadStore = null }) {
  const maxCredits = limits.maxCredits || 500;
  const dailyCredits = limits.dailyCredits || 1500;
  const maxWaitSeconds = limits.maxWaitSeconds || 60;
  // claude.ai's connector timed out on tool calls of about 30 s, so hosted calls return well inside that.
  const callBudgetSeconds = limits.callBudgetSeconds || 25;
  const rate = createLimiter(limits.perMinute || 60, 60 * 1000, now);
  const metadataUrl = `${issuer}/.well-known/oauth-protected-resource`;

  function unauthorized(res, description, invalidToken) {
    const params = [`realm="cast"`, `resource_metadata="${metadataUrl}"`];
    if (invalidToken) params.push('error="invalid_token"');
    sendJson(res, 401, { error: invalidToken ? 'invalid_token' : 'unauthorized', error_description: description },
      { 'www-authenticate': `Bearer ${params.join(', ')}` });
  }

  function authenticate(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (!m) return { missing: true };
    const token = m[1];
    if (CREDIT_KEY.test(token)) return { key: token, principal: `key_${store.sha256(token).slice(0, 24)}` };
    const resolved = store.resolveAccessToken(token);
    return resolved ? { key: resolved.key, principal: resolved.principal } : { invalid: true };
  }

  function userError(message) {
    return Object.assign(new Error(message), { userFacing: true });
  }

  function makeServer(auth, write) {
    return createServer({
      env: {},
      write,
      key: auth.key,
      fetchImpl,
      configOverrides: { baseUrl: apiBaseUrl, maxCredits, maxWaitSeconds, callBudgetSeconds, readOnly: false, downloadDir: '/nonexistent' },
      hooks: {
        beforeSpend: (estimate) => {
          const spent = store.spentToday(auth.principal);
          if (spent + estimate > dailyCredits) {
            throw userError(`Nothing spent. This connection has a daily limit of ${dailyCredits} credits (${spent} used today). Try again tomorrow, or make the video yourself at https://cast.e3d.ai.`);
          }
        },
        afterSpend: (credits) => store.addSpend(auth.principal, credits),
      },
      hosted: {
        uploads: uploadStore ? uploadsForCaller({ store: uploadStore, key: auth.key, baseUrl: issuer }) : undefined,
        makeDownloadLink: (jobId, artifactId, meta) => {
          const token = store.seal({ t: 'dl', k: auth.key, j: jobId, a: artifactId, ty: meta.type, exp: now() + DOWNLOAD_TTL_SECONDS * 1000 });
          return { url: `${issuer}/mcp/dl/${token}`, expiresInSeconds: DOWNLOAD_TTL_SECONDS };
        },
      },
    });
  }

  async function post(req, res) {
    const auth = authenticate(req);
    if (auth.missing) return unauthorized(res, 'Authorization required');
    if (auth.invalid) return unauthorized(res, 'The access token is invalid, expired or revoked', true);
    if (!rate(auth.principal)) {
      return sendJson(res, 429, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rate limit exceeded, slow down' } }, { 'retry-after': '30' });
    }
    let message;
    try {
      const raw = await readBody(req, 256 * 1024);
      message = JSON.parse(raw);
    } catch (error) {
      const status = error.status === 413 ? 413 : 400;
      if (status === 413) res.once('finish', () => req.destroy());
      return sendJson(res, status, { jsonrpc: '2.0', id: null, error: { code: status === 413 ? -32600 : -32700, message: status === 413 ? 'Request too large' : 'Parse error' } });
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one JSON-RPC message per request (batching is not supported)' } });
    }
    const out = [];
    const server = makeServer(auth, (m) => out.push(m));
    try {
      await server.handle(message);
    } catch (_error) {
      return sendJson(res, 500, { jsonrpc: '2.0', id: message.id === undefined ? null : message.id, error: { code: -32603, message: 'Internal error' } });
    }
    if (!out.length) {
      res.writeHead(202, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
      return res.end();
    }
    return sendJson(res, 200, out[0]);
  }

  // Static description of the server for directories that cannot sign in to scan it. It is built from the real
  // tool list, so it cannot drift, and it is the same public metadata an authenticated client sees. Calling a tool
  // still needs OAuth.
  async function serverCard(req, res) {
    const out = [];
    const server = makeServer({ key: '', principal: 'server-card' }, (m) => out.push(m));
    let n = 0;
    const ask = async (method, params) => {
      out.length = 0;
      await server.handle({ jsonrpc: '2.0', id: ++n, method, params });
      return (out[0] && out[0].result) || {};
    };
    try {
      const init = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'server-card', version: '1' } });
      const tools = (await ask('tools/list')).tools || [];
      const prompts = (await ask('prompts/list')).prompts || [];
      const resources = (await ask('resources/list')).resources || [];
      sendJson(res, 200, {
        serverInfo: { name: (init.serverInfo && init.serverInfo.name) || 'e3d-cast', title: 'Cast by E3D', version: (init.serverInfo && init.serverInfo.version) || '1.0.0' },
        description: 'Make captioned videos from a topic, script or song. Quote first, pay per video.',
        documentationUrl: `${issuer}/connect`,
        endpoint: `${issuer}/mcp`,
        transport: 'streamable-http',
        authentication: { required: true, schemes: ['oauth2'], protectedResourceMetadata: metadataUrl },
        instructions: init.instructions,
        tools,
        prompts,
        resources,
      }, { 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' });
    } catch (_error) {
      sendJson(res, 500, { error: 'server_card_unavailable' });
    }
  }

  async function download(req, res, token) {
    const headers = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
    const fail = (status, text) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers }); res.end(text); };
    const grant = store.open(token);
    if (!grant || grant.t !== 'dl' || typeof grant.exp !== 'number') return fail(404, 'This download link is not valid.');
    if (grant.exp <= now()) return fail(410, 'This download link has expired. Ask your assistant for a new one.');
    if (!JOB_ID.test(grant.j) || !ARTIFACT_ID.test(grant.a)) return fail(404, 'This download link is not valid.');
    const client = createClient({ baseUrl: apiBaseUrl, key: grant.k, fetchImpl, timeoutMs: 120000 });
    let upstream;
    try {
      upstream = await client.raw(`/api/cast/jobs/${grant.j}/artifacts/${grant.a}`, { auth: true });
    } catch (error) {
      return fail(502, redact(error.message, grant.k));
    }
    if (!upstream.ok || !upstream.body) return fail(upstream.status === 404 ? 404 : 502, 'The file is not available (it may have expired).');
    const type = String(upstream.headers.get('content-type') || '').split(';')[0].trim();
    const contentType = CONTENT_TYPES.has(type) ? type : 'application/octet-stream';
    const length = upstream.headers.get('content-length');
    const filename = `${grant.j}-${grant.a}.${FILE_EXT[grant.ty] || 'bin'}`;
    res.writeHead(200, {
      ...headers,
      'content-type': contentType,
      'content-disposition': `attachment; filename="${filename}"`,
      ...(length ? { 'content-length': length } : {}),
    });
    const { Readable } = require('stream');
    const { pipeline } = require('stream/promises');
    try {
      await pipeline(Readable.fromWeb(upstream.body), res);
    } catch (_error) {
      res.destroy();
    }
  }

  async function handle(req, res, url) {
    const p = url.pathname;
    if (p === '/mcp' || p === '/mcp/') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type, authorization, mcp-protocol-version, mcp-session-id',
          'access-control-expose-headers': 'www-authenticate',
          'access-control-max-age': '600',
        });
        res.end();
        return true;
      }
      if (req.method === 'POST') { await post(req, res); return true; }
      res.writeHead(405, { allow: 'POST, OPTIONS', 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ error: 'method_not_allowed', error_description: 'POST JSON-RPC messages to this endpoint' }));
      return true;
    }
    if (p === '/.well-known/mcp/server-card.json' && (req.method === 'GET' || req.method === 'HEAD')) {
      await serverCard(req, res);
      return true;
    }
    const dl = /^\/mcp\/dl\/([A-Za-z0-9_-]{20,2000})$/.exec(p);
    if (dl && req.method === 'GET') { await download(req, res, dl[1]); return true; }
    return false;
  }

  return { handle, limits: { maxCredits, dailyCredits, maxWaitSeconds } };
}

module.exports = { createMcpHttp };
