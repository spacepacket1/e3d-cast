'use strict';

// HTTP side of hosted uploads, mounted by src/server/index.js:
//
//   GET /u/<token>                the upload page (static HTML, token read by the page from its own URL)
//   GET /ui-api/uploads/<token>   what the page may know about the link (no owner details)
//   PUT /ui-api/uploads/<token>   the raw file body, streamed to disk
//
// The token is the authorization. Every response is no-store, unframeable and sends no referrer, so the
// token does not leak through caches, embedding or the Referer header.

const fs = require('fs');
const path = require('path');
const { TOKEN_RE, UploadError } = require('./store');

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
};

function send(res, status, body, extra = {}) {
  const isJson = typeof body !== 'string';
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', ...extra });
  res.end(payload);
}

function createUploadRoutes({ store, uiDir, limiter }) {
  const failedLookups = limiter || (() => true);

  function clientId(req) {
    return String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown');
  }

  function page(res) {
    const file = path.join(uiDir, 'upload.html');
    let html;
    try { html = fs.readFileSync(file, 'utf8'); } catch (_error) { return send(res, 404, { error: 'not found' }); }
    return send(res, 200, html);
  }

  async function handle(req, res, url) {
    const p = url.pathname;
    const pageMatch = /^\/u\/([^/]*)$/.exec(p);
    if (pageMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      // the page itself is the same for every link; whether the token is valid is decided by the status call
      if (req.method === 'HEAD') { res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' }); res.end(); return true; }
      page(res);
      return true;
    }
    const apiMatch = /^\/ui-api\/uploads\/([^/]+)$/.exec(p);
    if (!apiMatch) return false;
    const token = apiMatch[1];
    if (!TOKEN_RE.test(token)) { send(res, 404, { error: 'This upload link is not valid.', code: 'NOT_FOUND' }); return true; }

    if (req.method === 'GET') {
      const info = store.describeToken(token);
      if (!info) {
        if (!failedLookups(clientId(req))) send(res, 429, { error: 'Too many attempts. Wait a minute.', code: 'RATE_LIMITED' }, { 'retry-after': '60' });
        else send(res, 404, { error: 'This upload link is not valid.', code: 'NOT_FOUND' });
        return true;
      }
      send(res, 200, info);
      return true;
    }
    if (req.method === 'PUT') {
      try {
        const result = await store.receive(token, req, req.headers, { label: url.searchParams ? url.searchParams.get('label') : undefined });
        send(res, 201, result.label !== undefined
          ? { uploadId: result.uploadId, bytes: result.bytes, durationSeconds: result.durationSeconds, width: result.width, height: result.height, label: result.label, clipCount: result.clipCount, remainingFiles: result.remainingFiles }
          : { uploadId: result.uploadId, bytes: result.bytes, durationSeconds: result.durationSeconds });
      } catch (error) {
        if (!(error instanceof UploadError)) {
          send(res, 500, { error: 'Upload failed.', code: 'UPLOAD_FAILED' });
          return true;
        }
        if (error.code === 'NOT_FOUND' && !failedLookups(clientId(req))) {
          send(res, 429, { error: 'Too many attempts. Wait a minute.', code: 'RATE_LIMITED' }, { 'retry-after': '60' });
        } else {
          send(res, error.status, { error: error.message, code: error.code }, error.status === 413 ? { connection: 'close' } : {});
        }
        // stop reading what the client is still sending
        if (error.status === 413) res.once('finish', () => req.destroy());
      }
      return true;
    }
    res.writeHead(405, { ...SECURITY_HEADERS, allow: 'GET, PUT' });
    res.end();
    return true;
  }

  return { handle };
}

module.exports = { createUploadRoutes, SECURITY_HEADERS };
