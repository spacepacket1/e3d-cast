'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { URL } = require('url');
const { createStore } = require('../oauth/store');
const { createOAuth, createLimiter, CREDIT_KEY } = require('../oauth/handlers');
const { createUploadStore, UploadError, ownerHashForKey } = require('../uploads/store');
const { createUploadRoutes } = require('../uploads/routes');
const { createFootageLinkHandler } = require('../uploads/footageLink');
const { createMcpHttp } = require('../mcp/http');

function loadDotEnv(cwd) {
  const filePath = path.join(cwd, '.env');
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index === -1) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (!process.env[key]) process.env[key] = value;
  }
}

loadDotEnv(process.cwd());

function getEnv(name, fallback = '') {
  const value = process.env[name];
  return value == null || value === '' ? fallback : String(value);
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.mp4':
      return 'video/mp4';
    case '.srt':
      return 'application/x-subrip';
    case '.txt':
      return 'text/plain; charset=utf-8';
    case '.xml':
      return 'application/xml; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

function json(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload, null, 2));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sanitizeFileName(name) {
  return String(name || 'upload.bin').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 120) || 'upload.bin';
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

// Headers describing the browser's own request context, plus the standard
// hop-by-hop headers (RFC 7230 6.1) that only apply to one leg of a proxy
// chain. This proxy call is a trusted server-to-server hop, not the original
// browser request — forwarding it verbatim causes real breakage upstream:
// - origin: trips the upstream API's strict CORS allowlist (it doesn't
//   include cast.e3d.ai), turning into a 500 for every real browser client.
// - connection/upgrade: production nginx unconditionally sends
//   "Connection: upgrade" on this location block (websocket-support
//   boilerplate applied to a plain HTTP proxy). Relayed as-is to the
//   upstream fetch(), the upstream API hangs trying to negotiate a
//   protocol upgrade nobody asked for, and /ui-api/payments/credits/*
//   times out behind nginx even though it answers instantly over loopback.
const DROPPED_PROXY_HEADERS = new Set([
  'host',
  'origin',
  'connection',
  'upgrade',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
]);

function proxyHeaders(reqHeaders, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  for (const [key, value] of Object.entries(reqHeaders || {})) {
    if (value == null) continue;
    if (DROPPED_PROXY_HEADERS.has(key.toLowerCase())) continue;
    headers[key] = value;
  }
  return headers;
}

// A request target is origin-form when it is a path: one leading "/" that is not followed by "/" or "\", and no control characters. The WHATWG URL
// parser treats "\" as "/" in special schemes and silently drops tabs and newlines, so "//host", "/\host" and "/<TAB>/host" all parse as
// protocol-relative references that REPLACE the host. new URL(req.url, upstream) then pointed the proxy at an arbitrary server (SSRF).
// resolveUpstream() rejects those shapes up front and, as the final guard, asserts the resolved origin is the configured upstream.
class BadRequestTarget extends Error {}

function isOriginForm(rawUrl) {
  const raw = String(rawUrl || '');
  return /^\/(?![/\\])/.test(raw) && !/[\u0000-\u001f\u007f]/.test(raw);
}

function resolveUpstream(rawUrl, baseUrl) {
  if (!isOriginForm(rawUrl)) throw new BadRequestTarget('invalid request target');
  const base = new URL(baseUrl);
  const target = new URL(String(rawUrl), base);
  if (target.origin !== base.origin || target.username || target.password) throw new BadRequestTarget('invalid request target');
  return target;
}

async function proxyRequest(req, res, targetBaseUrl, overrides = {}) {
  const target = resolveUpstream(req.url, targetBaseUrl);
  const hasOverride = overrides.body !== undefined;
  const body = hasOverride ? overrides.body : (['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req));
  // redirect: 'manual' -- a redirect from the upstream is handed back to the caller, never followed from here (a followed redirect reaches
  // loopback and internal services on this host).
  const response = await fetch(target, {
    method: req.method,
    headers: (() => {
      const headers = proxyHeaders(req.headers);
      if (hasOverride) for (const name of Object.keys(headers)) if (name.toLowerCase() === 'content-length') delete headers[name];
      return headers;
    })(),
    body,
    redirect: 'manual',
  });
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'transfer-encoding') return;
    res.setHeader(key, value);
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  res.end(buffer);
}

async function handleUpload(req, res, options) {
  const body = JSON.parse(String(await readBody(req) || '{}') || '{}');
  const fileName = sanitizeFileName(body.fileName);
  const uploadId = `cast_upload_${crypto.randomBytes(8).toString('hex')}`;
  const uploadDir = options.uploadDir;
  ensureDir(uploadDir);
  const payload = String(body.dataBase64 || '');
  if (!payload) {
    return json(res, 400, { error: 'dataBase64 is required', code: 'INVALID_UPLOAD_BODY' });
  }
  const fileBuffer = Buffer.from(payload, 'base64');
  const fileExt = path.extname(fileName) || '.bin';
  const storedFileName = `${uploadId}${fileExt}`;
  const filePath = path.join(uploadDir, storedFileName);
  fs.writeFileSync(filePath, fileBuffer);
  const manifest = {
    uploadId,
    fileName,
    contentType: String(body.contentType || 'application/octet-stream'),
    sizeBytes: fileBuffer.length,
    path: filePath,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(uploadDir, `${uploadId}.json`), JSON.stringify(manifest, null, 2));
  return json(res, 201, manifest);
}

async function forwardServiceCall(req, res, targetBaseUrl, serviceToken) {
  // The service token is only used to attribute agent-tier pricing upstream
  // (see productPaymentsRoutes.js handleQuoteCredits/handlePurchaseCredits,
  // which treat it as optional). Wallet purchase quoting/registration works
  // without it, so a missing token must not block those routes entirely.
  const routePath = req.url.replace(/^\/ui-api/, '/api');
  const target = resolveUpstream(routePath, targetBaseUrl);
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
  const response = await fetch(target, {
    method: req.method,
    headers: proxyHeaders(req.headers, {
      ...(serviceToken ? { authorization: `Bearer ${serviceToken}` } : {}),
      'content-type': req.headers['content-type'] || 'application/json',
    }),
    body,
    redirect: 'manual',
  });
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'transfer-encoding') return;
    res.setHeader(key, value);
  });
  res.end(Buffer.from(await response.arrayBuffer()));
}

function serveFile(res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.statusCode = 404;
    res.end('not found');
    return;
  }
  res.statusCode = 200;
  res.setHeader('content-type', contentTypeFor(filePath));
  // index.html/gallery.html/etc. reference app.js/styles.css by a
  // content-hashed ?v= query string, so *those* are safe to cache far in
  // the future -- but the HTML shell itself was being served with no
  // cache-control at all, leaving each browser's own (inconsistent,
  // sometimes surprisingly sticky) heuristic caching in charge of when a
  // deploy actually became visible. Explicit no-cache forces revalidation
  // on every load instead.
  if (path.extname(filePath).toLowerCase() === '.html') {
    res.setHeader('cache-control', 'no-cache');
  }
  res.end(fs.readFileSync(filePath));
}

// Public sample gallery assets can be large videos, so this streams via
// fs.createReadStream and honors Range requests -- serveFile()'s
// fs.readFileSync would load the entire file into memory per request and
// gives browsers no way to seek or resume a partial download.
const CLEAN_PAGES = new Set(['/connect', '/studio']);

function serveSampleAsset(req, res, publicSamplesDir, requestPath) {
  const relative = decodeURIComponent(requestPath.replace(/^\/samples\//, ''));
  const resolved = path.resolve(publicSamplesDir, relative);
  const root = path.resolve(publicSamplesDir) + path.sep;
  if (!resolved.startsWith(root)) {
    res.statusCode = 400;
    res.end('invalid path');
    return;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    res.statusCode = 404;
    res.end('not found');
    return;
  }
  const isHead = req.method === 'HEAD';
  const stat = fs.statSync(resolved);
  const contentType = contentTypeFor(resolved);
  const range = req.headers ? req.headers.range : null;
  if (!range) {
    res.statusCode = 200;
    res.setHeader('content-type', contentType);
    res.setHeader('content-length', stat.size);
    res.setHeader('accept-ranges', 'bytes');
    if (isHead) {
      res.end();
      return;
    }
    fs.createReadStream(resolved).pipe(res);
    return;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    res.statusCode = 416;
    res.setHeader('content-range', `bytes */${stat.size}`);
    res.end();
    return;
  }
  const start = match[1] ? Number(match[1]) : 0;
  const end = match[2] ? Number(match[2]) : stat.size - 1;
  if (start > end || end >= stat.size) {
    res.statusCode = 416;
    res.setHeader('content-range', `bytes */${stat.size}`);
    res.end();
    return;
  }
  res.statusCode = 206;
  res.setHeader('content-type', contentType);
  res.setHeader('content-range', `bytes ${start}-${end}/${stat.size}`);
  res.setHeader('content-length', end - start + 1);
  res.setHeader('accept-ranges', 'bytes');
  if (isHead) {
    res.end();
    return;
  }
  fs.createReadStream(resolved, { start, end }).pipe(res);
}

// Jobs that name the user's own clips (options.clips). The API does not check who owns an upload, so this is the
// one place that does it for the web UI: every clip must be a ready footage upload owned by the credit key that
// is submitting the job. Anything else is refused here and never reaches the API. Requests without clips pass
// through untouched.
const CLIP_JOB_PATHS = new Set(['/api/cast/jobs', '/api/cast/jobs/quote', '/api/cast/prompt-to-podcast', '/api/cast/prompt-to-podcast/quote']);
function checkClips(raw, authorization, store) {
  let body;
  try { body = JSON.parse(String(raw || '')); } catch (_error) { return { body: raw }; }
  const options = body && typeof body === 'object' ? body.options : undefined;
  if (!options || typeof options !== 'object' || options.clips === undefined) return { body: raw };
  const m = /^Bearer\s+(\S+)$/i.exec(authorization || '');
  if (!m || !CREDIT_KEY.test(m[1])) return { status: 401, error: 'Your own clips need your Cast credit key. Add the key and try again.', code: 'CLIPS_NEED_KEY' };
  if (!Array.isArray(options.clips) || options.clips.length < 1 || options.clips.length > 10) return { status: 400, error: 'Choose between 1 and 10 clips.', code: 'INVALID_CLIPS' };
  const ownerHash = ownerHashForKey(m[1]);
  const clean = (text) => String(text === undefined || text === null ? '' : text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  const clips = [];
  for (const entry of options.clips) {
    const uploadId = entry && typeof entry.uploadId === 'string' ? entry.uploadId.trim() : '';
    if (!/^cast_upload_[0-9a-f]{16}$/.test(uploadId)) return { status: 400, error: 'A clip has an invalid upload id.', code: 'INVALID_CLIPS' };
    let held;
    try { held = store.resolveReady(uploadId, ownerHash, { footage: true }); } catch (error) {
      if (error instanceof UploadError) return { status: error.status === 404 ? 403 : error.status, error: error.message, code: error.code };
      return { status: 500, error: 'Could not check the clips.', code: 'CLIPS_CHECK_FAILED' };
    }
    clips.push({ uploadId, label: clean(entry.label) || clean(held.label) || `Clip ${clips.length + 1}` });
  }
  return { body: JSON.stringify({ ...body, options: { ...options, clips } }) };
}

function createServer(config = {}) {
  const rootDir = config.rootDir || path.resolve(__dirname, '..', '..');
  const uiDir = config.uiDir || getEnv('CAST_UI_DIR', path.join(rootDir, 'src', 'ui'));
  const targetBaseUrl = config.spacepacketApiUrl || getEnv('SPACEPACKET_API_URL', 'http://localhost:3000');
  const uploadDir = config.uploadDir || getEnv('CAST_UPLOAD_DIR', path.join(getEnv('CAST_STORAGE_DIR', '/tmp/e3d-pod2vid'), 'uploads'));
  const publicSamplesDir = config.publicSamplesDir || getEnv('CAST_PUBLIC_SAMPLES_DIR', path.join(getEnv('CAST_STORAGE_DIR', '/tmp/e3d-pod2vid'), 'public-samples'));
  const publicBaseUrl = getEnv('CAST_PUBLIC_BASE_URL', 'https://cast.e3d.ai');
  const getE3dUrl = getEnv('CAST_GET_E3D_URL', 'https://e3d.ai/token');
  const serviceToken = getEnv('SPACEPACKET_SERVICE_BEARER_TOKEN', '');
  const allowFreeSampleRender = getEnv('CAST_ALLOW_FREE_SAMPLE_RENDER', 'true') !== 'false';

  ensureDir(uploadDir);

  // Upload links for the hosted MCP (cast_request_upload): file-backed in the upload dir, the same dir the worker reads.
  const uploadStore = createUploadStore({
    dir: uploadDir,
    maxBytes: Number(getEnv('CAST_HOSTED_UPLOAD_MAX_MB', '80')) * 1024 * 1024,
    footageMaxBytes: Number(getEnv('CAST_FOOTAGE_MAX_MB', '150')) * 1024 * 1024,
    footageTotalBytes: Number(getEnv('CAST_FOOTAGE_TOTAL_MB', '400')) * 1024 * 1024,
    footageMaxFiles: Number(getEnv('CAST_FOOTAGE_MAX_FILES', '10')),
    footageMaxSeconds: Number(getEnv('CAST_FOOTAGE_MAX_SECONDS', '60')),
  });
  const uploadRoutes = createUploadRoutes({ store: uploadStore, uiDir, limiter: createLimiter(30, 60 * 1000) });
  // Footage links for the web UI (clips for the "my own clips" backdrop): needs a real Cast credit key.
  const footageLinks = createFootageLinkHandler({ store: uploadStore, apiBaseUrl: targetBaseUrl, limiter: createLimiter(20, 60 * 1000) });

  // Hosted MCP + OAuth ("Connect Cast to Claude"). Disable with CAST_HOSTED_MCP=off.
  const hostedMcpOn = getEnv('CAST_HOSTED_MCP', 'on') !== 'off' && config.hostedMcp !== false;
  let oauth = null;
  let mcpHttp = null;
  let oauthStore = null;
  if (hostedMcpOn) {
    const issuer = (config.publicBaseUrl || publicBaseUrl).replace(/\/+$/, '');
    const oauthDir = config.oauthDir || getEnv('CAST_OAUTH_DIR', path.join(getEnv('CAST_STORAGE_DIR', '/tmp/e3d-pod2vid'), 'oauth'));
    oauthStore = createStore({ dir: oauthDir, secret: config.oauthSecret || getEnv('CAST_OAUTH_SECRET', '') });
    const verifyKey = async (key) => {
      try {
        const response = await fetch(new URL('/api/payments/credits/balance?product=cast', targetBaseUrl), {
          headers: { authorization: `Bearer ${key}` },
          redirect: 'manual',
        });
        if (response.ok) return { ok: true };
        if ([401, 403, 404].includes(response.status)) return { ok: false, kind: 'invalid' };
        return { ok: false, kind: 'error' };
      } catch (_error) {
        return { ok: false, kind: 'error' };
      }
    };
    const mcpLimits = {
      maxCredits: Number(getEnv('CAST_HOSTED_MCP_MAX_CREDITS', '500')),
      dailyCredits: Number(getEnv('CAST_HOSTED_MCP_DAILY_CREDITS', '1500')),
      callBudgetSeconds: Number(getEnv('CAST_HOSTED_MCP_CALL_BUDGET_SEC', '25')),
    };
    oauth = createOAuth({ store: oauthStore, issuer, uiDir, verifyKey, limits: mcpLimits });
    mcpHttp = createMcpHttp({ store: oauthStore, issuer, apiBaseUrl: targetBaseUrl, limits: mcpLimits, uploadStore });
  }

  const server = http.createServer(async (req, res) => {
    try {
      // Refuse anything that is not a plain path before any routing: the routes below test the parsed pathname while the forwarders
      // use the raw request target, and for "//host/..." those disagree.
      if (!isOriginForm(req.url)) {
        return json(res, 400, { error: 'invalid request target', code: 'BAD_REQUEST_TARGET' });
      }
      const requestUrl = new URL(req.url, 'http://127.0.0.1');
      if (oauth && (await oauth.handle(req, res, requestUrl))) return;
      if (mcpHttp && (await mcpHttp.handle(req, res, requestUrl))) return;
      if (await uploadRoutes.handle(req, res, requestUrl)) return;
      if (await footageLinks.handle(req, res, requestUrl)) return;
      if (req.method === 'GET' && requestUrl.pathname === '/ui-api/config') {
        return json(res, 200, {
          publicBaseUrl,
          getE3dUrl,
          allowFreeSampleRender,
          features: {
            uploadMode: true,
            sourceUrlMode: true,
            transcriptMode: true,
            sampleMode: true,
            nftMintAvailable: false,
          },
        });
      }
      if (req.method === 'POST' && requestUrl.pathname === '/ui-api/uploads') {
        return handleUpload(req, res, { uploadDir });
      }
      if (
        (req.method === 'GET' || req.method === 'HEAD')
        && requestUrl.pathname.startsWith('/samples/')
      ) {
        return serveSampleAsset(req, res, publicSamplesDir, requestUrl.pathname);
      }
      if (
        requestUrl.pathname === '/ui-api/payments/credits/quote'
        || requestUrl.pathname === '/ui-api/payments/credits/purchase'
        || requestUrl.pathname === '/ui-api/payments/stripe/packs'
        || requestUrl.pathname === '/ui-api/payments/stripe/checkout'
        || requestUrl.pathname.startsWith('/ui-api/payments/stripe/session/')
      ) {
        return forwardServiceCall(req, res, targetBaseUrl, serviceToken);
      }
      if (req.method === 'POST' && CLIP_JOB_PATHS.has(requestUrl.pathname)) {
        const raw = await readBody(req);
        const checked = checkClips(raw, req.headers.authorization, uploadStore);
        if (checked.error) return json(res, checked.status, { error: checked.error, code: checked.code });
        return proxyRequest(req, res, targetBaseUrl, { body: checked.body });
      }
      if (
        requestUrl.pathname.startsWith('/api/')
        || requestUrl.pathname === '/llms.txt'
        || requestUrl.pathname.startsWith('/.well-known/')
        || requestUrl.pathname.startsWith('/openapi/')
      ) {
        return proxyRequest(req, res, targetBaseUrl);
      }

      // Stripe Checkout returns to the site root (STRIPE_SUCCESS_URL / STRIPE_CANCEL_URL are configured
      // outside this repo); the creation workspace now lives at /studio, so hand the return over there.
      if (requestUrl.pathname === '/' && (requestUrl.searchParams.has('stripe_session_id') || requestUrl.searchParams.has('stripe_cancelled'))) {
        res.statusCode = 302;
        res.setHeader('location', `/studio${requestUrl.search}`);
        res.setHeader('cache-control', 'no-store');
        return res.end();
      }
      if (requestUrl.pathname === '/studio/') {
        res.statusCode = 301;
        res.setHeader('location', `/studio${requestUrl.search}`);
        return res.end();
      }

      // clean URLs for a few pages that are linked without an extension (/connect)
      const relativePath = requestUrl.pathname === '/' ? '/index.html' : CLEAN_PAGES.has(requestUrl.pathname) ? `${requestUrl.pathname}.html` : requestUrl.pathname;
      const filePath = path.join(uiDir, relativePath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        return serveFile(res, filePath);
      }
      return serveFile(res, path.join(uiDir, 'index.html'));
    } catch (error) {
      if (error instanceof BadRequestTarget) return json(res, 400, { error: 'invalid request target', code: 'BAD_REQUEST_TARGET' });
      return json(res, 500, {
        error: error && error.message ? error.message : 'internal_error',
        code: 'UI_SERVER_ERROR',
      });
    }
  });
  // Node's default request timeout is 5 minutes; an 80 MB upload on a slow connection needs longer (the store enforces its own 10 minute deadline).
  server.requestTimeout = 12 * 60 * 1000;
  server.on('close', () => { if (oauthStore) oauthStore.stop(); uploadStore.stop(); });
  return server;
}

if (require.main === module) {
  const port = Number(getEnv('CAST_UI_PORT', '3200'));
  const server = createServer();
  server.listen(port, () => {
    console.log(`Cast UI server listening on http://127.0.0.1:${port}`);
  });
}

module.exports = {
  BadRequestTarget,
  createServer,
  isOriginForm,
  resolveUpstream,
  handleUpload,
  loadDotEnv,
  proxyHeaders,
};
