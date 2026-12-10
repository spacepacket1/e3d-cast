'use strict';

// POST /ui-api/footage/link: lets the web UI, which holds the user's credit key, open an upload link for
// footage (spec 5) without going through the MCP. The key is checked against the API (a real, current Cast
// credit key), and the link is owned by that key exactly like a link requested through the hosted MCP, so the
// same ownership check applies when a job names the resulting clips. The browser then PUTs each clip to
// /ui-api/uploads/<token>?label=... (the same endpoint and validation as every other upload).

const { readBody, sendJson, CREDIT_KEY } = require('../oauth/handlers');
const { ownerHashForKey, UploadError } = require('./store');

function createFootageLinkHandler({ store, apiBaseUrl, fetchImpl = fetch, limiter }) {
  const allowed = limiter || (() => true);

  async function keyIsValid(key) {
    try {
      const response = await fetchImpl(new URL('/api/payments/credits/balance?product=cast', apiBaseUrl), { headers: { authorization: `Bearer ${key}` }, redirect: 'manual' });
      return response.ok ? true : ([401, 403, 404].includes(response.status) ? false : null);
    } catch (_error) {
      return null;
    }
  }

  async function handle(req, res, url) {
    if (url.pathname !== '/ui-api/footage/link') return false;
    const headers = { 'cache-control': 'no-store' };
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }, { ...headers, allow: 'POST' }); return true; }
    const clientId = String(req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown');
    if (!allowed(clientId)) { sendJson(res, 429, { error: 'Too many requests. Wait a minute.' }, { ...headers, 'retry-after': '60' }); return true; }
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (!m || !CREDIT_KEY.test(m[1])) { sendJson(res, 401, { error: 'Add your Cast credit key first. Clips need a paid key.' }, headers); return true; }
    const key = m[1];
    let body = {};
    try {
      const raw = await readBody(req, 4096);
      body = raw ? JSON.parse(raw) : {};
    } catch (_error) { sendJson(res, 400, { error: 'Send a small JSON body.' }, headers); return true; }
    const valid = await keyIsValid(key);
    if (valid === false) { sendJson(res, 401, { error: 'That credit key was not accepted.' }, headers); return true; }
    if (valid === null) { sendJson(res, 502, { error: 'Cast could not check your key just now. Try again.' }, headers); return true; }
    try {
      const out = store.request({ ownerHash: ownerHashForKey(key), purpose: 'footage', orientation: body && body.orientation });
      sendJson(res, 201, {
        token: out.token,
        expiresAt: out.expiresAt,
        orientation: out.orientation,
        maxFiles: out.maxFiles,
        maxBytes: out.maxBytes,
        totalBytes: out.totalBytes,
        maxSeconds: out.maxSeconds,
      }, headers);
    } catch (error) {
      if (error instanceof UploadError) sendJson(res, error.status, { error: error.message, code: error.code }, headers);
      else sendJson(res, 500, { error: 'Could not create an upload link.' }, headers);
    }
    return true;
  }

  return { handle };
}

module.exports = { createFootageLinkHandler };
