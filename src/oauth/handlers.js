'use strict';

// OAuth 2.1 authorization server for the hosted Cast MCP (authorization code + PKCE S256,
// dynamic client registration, rotating refresh tokens). The "login" is the user's Cast
// credit key, which the consent page already has in the browser; the key itself is never
// returned to the connecting app. The app only receives revocable tokens.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_BODY = 32 * 1024;
const CREDIT_KEY = /^e3d_cast_pay_[0-9a-zA-Z]{32,128}$/;
const BLOCKED_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'about:', 'blob:', 'ftp:', 'ws:', 'wss:']);

// ---- small helpers ---------------------------------------------------------

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'access-control-allow-origin': '*',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (over) return; // discard the rest; the caller closes the connection after replying
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readParams(req) {
  const raw = await readBody(req);
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type === 'application/json') {
    let parsed;
    try { parsed = JSON.parse(raw || '{}'); } catch (_error) { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Object.assign(new Error('expected a JSON object'), { status: 400 });
    return parsed;
  }
  if (type === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(raw));
  throw Object.assign(new Error('unsupported content type'), { status: 415 });
}

// nginx appends the address it saw to X-Forwarded-For, so the LAST entry is the trustworthy one.
function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return forwarded.length ? forwarded[forwarded.length - 1] : (req.socket && req.socket.remoteAddress) || 'unknown';
}

function createLimiter(limit, windowMs, now = Date.now) {
  const hits = new Map();
  return (id) => {
    const t = now();
    const entry = hits.get(id);
    if (!entry || entry.reset <= t) {
      hits.set(id, { count: 1, reset: t + windowMs });
      if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  };
}

function pkceMatches(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(challenge));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function validateRedirectUri(uri) {
  if (typeof uri !== 'string' || uri.length > 500 || /[\u0000-\u001f\s]/.test(uri)) return false;
  let parsed;
  try { parsed = new URL(uri); } catch (_error) { return false; }
  if (parsed.hash) return false;
  if (BLOCKED_SCHEMES.has(parsed.protocol)) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  // Custom schemes used by desktop apps (for example cursor://). Must look like a reverse-domain or app scheme.
  return /^[a-z][a-z0-9+.-]{2,40}:$/.test(parsed.protocol);
}

function cleanName(value) {
  const name = String(value || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return name || 'MCP client';
}

// ---- the handler -----------------------------------------------------------

function createOAuth({ store, issuer, uiDir, verifyKey, limits = {}, now = Date.now }) {
  const registerLimit = createLimiter(10, 60 * 60 * 1000, now);
  const approveLimit = createLimiter(20, 10 * 60 * 1000, now);
  const tokenLimit = createLimiter(60, 60 * 1000, now);
  const grantsLimit = createLimiter(30, 10 * 60 * 1000, now);

  const resource = `${issuer}/mcp`;

  function protectedResourceMetadata() {
    return {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['cast'],
      resource_name: 'Cast video MCP',
      resource_documentation: `${issuer}/agent.html#mcp`,
    };
  }

  function authorizationServerMetadata() {
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['cast'],
      service_documentation: `${issuer}/agent.html#mcp`,
    };
  }

  function oauthError(res, status, error, description) {
    return sendJson(res, status, { error, error_description: description });
  }

  async function register(req, res) {
    if (!registerLimit(clientIp(req))) return oauthError(res, 429, 'temporarily_unavailable', 'Too many registrations. Try again later.');
    let body;
    try { body = await readParams(req); } catch (error) { return oauthError(res, error.status || 400, 'invalid_client_metadata', error.message); }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(validateRedirectUri)) {
      return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be 1-5 https URLs (http only for localhost, or an app URL scheme) with no fragment');
    }
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
      return oauthError(res, 400, 'invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported');
    }
    const client = store.registerClient({ name: cleanName(body.client_name), redirectUris: [...new Set(uris)] });
    if (!client) return oauthError(res, 503, 'temporarily_unavailable', 'Client registry is full');
    return sendJson(res, 201, {
      client_id: client.id,
      client_id_issued_at: Math.floor(client.createdAt / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'cast',
    });
  }

  // Validates the pieces of an authorization request that must never be echoed to an
  // unverified redirect_uri. Returns { client } or { error }.
  function checkClient(clientId, redirectUri) {
    const client = store.getClient(String(clientId || ''));
    if (!client) return { error: 'Unknown application. Reconnect it from the app and try again.' };
    if (typeof redirectUri !== 'string' || !client.redirectUris.includes(redirectUri)) {
      return { error: 'This application used a redirect address it did not register.' };
    }
    return { client };
  }

  function serveAuthorizePage(req, res, url) {
    const q = url.searchParams;
    const check = checkClient(q.get('client_id'), q.get('redirect_uri'));
    const headers = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'content-security-policy': "frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    };
    if (check.error) {
      res.writeHead(400, headers);
      return res.end(`<!doctype html><meta charset="utf-8"><title>Cannot connect</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>Cannot connect</h1><p>${check.error.replace(/[<>&]/g, '')}</p><p><a href="/">Back to Cast</a></p></body>`);
    }
    const file = path.join(uiDir, 'authorize.html');
    if (!fs.existsSync(file)) { res.writeHead(404, headers); return res.end('not found'); }
    res.writeHead(200, headers);
    return res.end(fs.readFileSync(file));
  }

  function clientInfo(req, res, url) {
    const check = checkClient(url.searchParams.get('client_id'), url.searchParams.get('redirect_uri'));
    if (check.error) return sendJson(res, 400, { error: 'invalid_request', error_description: check.error });
    let host = '';
    try { const u = new URL(url.searchParams.get('redirect_uri')); host = u.protocol === 'https:' || u.protocol === 'http:' ? u.host : `${u.protocol}//`; } catch (_error) { /* ignore */ }
    return sendJson(res, 200, { name: check.client.name, redirect_host: host, limits: { max_credits_per_video: limits.maxCredits || null, max_credits_per_day: limits.dailyCredits || null } });
  }

  function redirectWith(redirectUri, params) {
    const target = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') target.searchParams.set(k, v);
    return target.toString();
  }

  async function approve(req, res) {
    if (!approveLimit(clientIp(req))) return oauthError(res, 429, 'temporarily_unavailable', 'Too many attempts. Wait a few minutes.');
    let body;
    try { body = await readParams(req); } catch (error) { return oauthError(res, error.status || 400, 'invalid_request', error.message); }
    const check = checkClient(body.client_id, body.redirect_uri);
    if (check.error) return oauthError(res, 400, 'invalid_request', check.error);
    const state = typeof body.state === 'string' && body.state.length <= 512 ? body.state : undefined;
    if (body.decision === 'deny') {
      return sendJson(res, 200, { redirect_to: redirectWith(body.redirect_uri, { error: 'access_denied', error_description: 'The user declined', state }) });
    }
    if (body.decision !== 'allow') return oauthError(res, 400, 'invalid_request', 'decision must be allow or deny');
    if (body.code_challenge_method !== 'S256' || typeof body.code_challenge !== 'string' || !/^[A-Za-z0-9\-._~]{43,128}$/.test(body.code_challenge)) {
      return oauthError(res, 400, 'invalid_request', 'PKCE with code_challenge_method S256 is required');
    }
    const key = typeof body.credit_key === 'string' ? body.credit_key.trim() : '';
    if (!CREDIT_KEY.test(key)) return oauthError(res, 400, 'invalid_request', 'That does not look like a Cast credit key');
    const verified = await verifyKey(key);
    if (!verified.ok) {
      return oauthError(res, verified.kind === 'invalid' ? 401 : 502, verified.kind === 'invalid' ? 'access_denied' : 'temporarily_unavailable',
        verified.kind === 'invalid' ? 'That credit key was not found.' : 'Could not check the key right now. Try again.');
    }
    const code = store.createCode({ clientId: check.client.id, redirectUri: body.redirect_uri, challenge: body.code_challenge, key });
    return sendJson(res, 200, { redirect_to: redirectWith(body.redirect_uri, { code, state }) });
  }

  async function token(req, res) {
    if (!tokenLimit(clientIp(req))) return oauthError(res, 429, 'temporarily_unavailable', 'Too many requests');
    let body;
    try { body = await readParams(req); } catch (error) { return oauthError(res, error.status || 400, 'invalid_request', error.message); }
    const clientId = String(body.client_id || '');
    const client = store.getClient(clientId);
    if (!client) return oauthError(res, 401, 'invalid_client', 'Unknown client_id');

    if (body.grant_type === 'authorization_code') {
      const taken = store.takeCode(String(body.code || ''));
      if (taken.replay) return oauthError(res, 400, 'invalid_grant', 'This code was already used');
      if (!taken.record) return oauthError(res, 400, 'invalid_grant', 'Invalid or expired code');
      const { record, hash } = taken;
      if (record.clientId !== client.id || record.redirectUri !== body.redirect_uri) return oauthError(res, 400, 'invalid_grant', 'Code does not match this client or redirect_uri');
      if (!pkceMatches(body.code_verifier, record.challenge)) return oauthError(res, 400, 'invalid_grant', 'PKCE verification failed');
      return sendJson(res, 200, store.createGrant({ clientId: client.id, record, codeHash: hash }));
    }

    if (body.grant_type === 'refresh_token') {
      const result = store.rotateRefresh(String(body.refresh_token || ''), client.id);
      if (result.error) return oauthError(res, 400, 'invalid_grant', 'Invalid, expired or already-used refresh token');
      return sendJson(res, 200, result.tokens);
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
  }

  async function revoke(req, res) {
    let body = {};
    try { body = await readParams(req); } catch (_error) { /* RFC 7009: always 200 */ }
    if (typeof body.token === 'string' && body.token) store.revokeByToken(body.token);
    return sendJson(res, 200, {});
  }

  function bearerKey(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
    return m && CREDIT_KEY.test(m[1]) ? m[1] : null;
  }

  async function grants(req, res, url) {
    if (!grantsLimit(clientIp(req))) return oauthError(res, 429, 'temporarily_unavailable', 'Too many requests');
    const key = bearerKey(req);
    if (!key) return oauthError(res, 401, 'invalid_token', 'Send your credit key as a Bearer token');
    const verified = await verifyKey(key);
    if (!verified.ok) return oauthError(res, verified.kind === 'invalid' ? 401 : 502, 'invalid_token', 'Credit key not accepted');
    if (url.pathname === '/oauth/grants') return sendJson(res, 200, { grants: store.listGrantsForKey(key) });
    let body;
    try { body = await readParams(req); } catch (error) { return oauthError(res, error.status || 400, 'invalid_request', error.message); }
    const done = store.revokeGrantForKey(String(body.id || ''), key);
    return sendJson(res, done ? 200 : 404, { revoked: done });
  }

  // Returns true when the request was handled here.
  async function handle(req, res, url) {
    const p = url.pathname;
    const isOptions = req.method === 'OPTIONS';
    const oauthPaths = ['/oauth/register', '/oauth/token', '/oauth/revoke', '/oauth/approve', '/oauth/grants', '/oauth/grants/revoke', '/oauth/client'];
    if (isOptions && (oauthPaths.includes(p) || p.startsWith('/.well-known/oauth-'))) {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, authorization, mcp-protocol-version',
        'access-control-max-age': '600',
      });
      res.end();
      return true;
    }
    if (req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) {
      sendJson(res, 200, protectedResourceMetadata(), { 'cache-control': 'public, max-age=300' });
      return true;
    }
    if (req.method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/oauth-authorization-server/mcp')) {
      sendJson(res, 200, authorizationServerMetadata(), { 'cache-control': 'public, max-age=300' });
      return true;
    }
    if (req.method === 'GET' && p === '/oauth/authorize') { serveAuthorizePage(req, res, url); return true; }
    if (req.method === 'GET' && p === '/oauth/client') { clientInfo(req, res, url); return true; }
    if (req.method === 'POST' && p === '/oauth/register') { await register(req, res); return true; }
    if (req.method === 'POST' && p === '/oauth/approve') { await approve(req, res); return true; }
    if (req.method === 'POST' && p === '/oauth/token') { await token(req, res); return true; }
    if (req.method === 'POST' && p === '/oauth/revoke') { await revoke(req, res); return true; }
    if (req.method === 'POST' && (p === '/oauth/grants' || p === '/oauth/grants/revoke')) { await grants(req, res, url); return true; }
    return false;
  }

  return { handle, resource, protectedResourceMetadata, authorizationServerMetadata };
}

module.exports = { createOAuth, readBody, sendJson, clientIp, createLimiter, validateRedirectUri, pkceMatches, CREDIT_KEY };
