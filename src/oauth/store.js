'use strict';

// File-backed state for the hosted MCP's OAuth server: registered clients, grants,
// tokens and daily spend counters. Everything sensitive is hashed or encrypted:
//
//   - access/refresh tokens are stored only as SHA-256 hashes
//   - the credit key behind a grant is stored AES-256-GCM encrypted, never in the clear
//   - the encryption secret comes from CAST_OAUTH_SECRET or a 0600 file next to the state
//
// Authorization codes live in memory only (60 second lifetime, single use).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const b64u = (buffer) => Buffer.from(buffer).toString('base64url');
const randomToken = (bytes = 32) => b64u(crypto.randomBytes(bytes));

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const MAX_CLIENTS = 1000;
const MAX_GRANTS_PER_KEY = 20;

function loadSecret(dir, envValue) {
  if (envValue) {
    const buf = /^[0-9a-f]{64}$/i.test(envValue) ? Buffer.from(envValue, 'hex') : crypto.createHash('sha256').update(envValue).digest();
    return buf;
  }
  const file = path.join(dir, 'secret.key');
  try {
    const existing = fs.readFileSync(file);
    if (existing.length === 32) return existing;
  } catch (_error) { /* create below */ }
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(file, fresh, { mode: 0o600 });
  return fresh;
}

function createStore({ dir, secret: secretEnv, now = Date.now } = {}) {
  if (!dir) throw new Error('oauth store needs a directory');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secret = loadSecret(dir, secretEnv);
  const file = path.join(dir, 'oauth-state.json');

  let state = { clients: {}, grants: {}, tokens: {}, spend: {} };
  try {
    const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
    state = { clients: loaded.clients || {}, grants: loaded.grants || {}, tokens: loaded.tokens || {}, spend: loaded.spend || {} };
  } catch (_error) { /* first run */ }

  const codes = new Map(); // codeHash -> record
  const usedCodes = new Map(); // codeHash -> { grantIds, exp } kept to detect replay

  let dirty = false;
  function flush() {
    if (!dirty) return;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, file);
    dirty = false;
  }
  function save() { dirty = true; flush(); }

  function prune() {
    const t = now();
    let changed = false;
    for (const [hash, token] of Object.entries(state.tokens)) {
      if (token.exp <= t || !state.grants[token.gid] || state.grants[token.gid].revoked) { delete state.tokens[hash]; changed = true; }
    }
    for (const [id, grant] of Object.entries(state.grants)) {
      if (grant.revoked && now() - grant.revokedAt > 7 * 24 * 3600 * 1000) { delete state.grants[id]; changed = true; }
    }
    const day = dayStamp();
    for (const [id, entry] of Object.entries(state.spend)) {
      if (entry.day !== day) { delete state.spend[id]; changed = true; }
    }
    for (const [hash, rec] of codes) if (rec.exp <= t) codes.delete(hash);
    for (const [hash, rec] of usedCodes) if (rec.exp <= t) usedCodes.delete(hash);
    if (changed) save();
  }
  const dayStamp = () => new Date(now()).toISOString().slice(0, 10);

  const timers = [setInterval(prune, 5 * 60 * 1000), setInterval(flush, 30 * 1000)];
  timers.forEach((timer) => timer.unref && timer.unref());
  prune();

  // ---- encryption helpers (also used for short-lived download links) ----
  function seal(payload) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return b64u(Buffer.concat([iv, cipher.getAuthTag(), ct]));
  }
  function open(token) {
    try {
      const buf = Buffer.from(token, 'base64url');
      if (buf.length < 29) return null;
      const decipher = crypto.createDecipheriv('aes-256-gcm', secret, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'));
    } catch (_error) {
      return null;
    }
  }

  // ---- clients ----
  function registerClient({ name, redirectUris }) {
    if (Object.keys(state.clients).length >= MAX_CLIENTS) {
      // Drop the oldest client that has no live grant, to keep a bound without blocking real users.
      const inUse = new Set(Object.values(state.grants).filter((g) => !g.revoked).map((g) => g.clientId));
      const oldest = Object.values(state.clients).filter((c) => !inUse.has(c.id)).sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) return null;
      delete state.clients[oldest.id];
    }
    const id = `cast_client_${randomToken(16)}`;
    state.clients[id] = { id, name, redirectUris, createdAt: now() };
    save();
    return state.clients[id];
  }
  const getClient = (id) => state.clients[id] || null;

  // ---- authorization codes ----
  function createCode({ clientId, redirectUri, challenge, key }) {
    const code = randomToken(32);
    codes.set(sha256(code), { clientId, redirectUri, challenge, keyEnc: seal({ k: key }), exp: now() + CODE_TTL_MS });
    return code;
  }
  // Returns { record } on success, { replay: true } if this code was already used (and revokes what it created).
  function takeCode(code) {
    const hash = sha256(code);
    const record = codes.get(hash);
    if (record) {
      codes.delete(hash);
      if (record.exp <= now()) return {};
      return { record, hash };
    }
    const used = usedCodes.get(hash);
    if (used) {
      used.grantIds.forEach((id) => revokeGrant(id));
      return { replay: true };
    }
    return {};
  }

  // ---- grants and tokens ----
  function issueTokens(gid) {
    const access = `cast_at_${randomToken(32)}`;
    const refresh = `cast_rt_${randomToken(32)}`;
    const t = now();
    state.tokens[sha256(access)] = { gid, type: 'access', exp: t + ACCESS_TTL_MS };
    state.tokens[sha256(refresh)] = { gid, type: 'refresh', exp: t + REFRESH_TTL_MS, used: false };
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000, scope: 'cast' };
  }

  function createGrant({ clientId, record, codeHash }) {
    const client = getClient(clientId);
    const key = open(record.keyEnc).k;
    const keyHash = sha256(key);
    const active = Object.values(state.grants).filter((g) => !g.revoked && g.keyHash === keyHash);
    if (active.length >= MAX_GRANTS_PER_KEY) {
      active.sort((a, b) => a.createdAt - b.createdAt).slice(0, active.length - MAX_GRANTS_PER_KEY + 1).forEach((g) => revokeGrant(g.id, true));
    }
    const id = `grant_${randomToken(12)}`;
    state.grants[id] = {
      id, clientId, clientName: client ? client.name : 'Unknown app', keyHash, keyEnc: record.keyEnc,
      createdAt: now(), lastUsedAt: null, revoked: false,
    };
    const tokens = issueTokens(id);
    usedCodes.set(codeHash, { grantIds: [id], exp: now() + 10 * 60 * 1000 });
    save();
    return tokens;
  }

  function rotateRefresh(refreshToken, clientId) {
    const hash = sha256(refreshToken);
    const token = state.tokens[hash];
    if (!token || token.type !== 'refresh') return { error: 'invalid_grant' };
    const grant = state.grants[token.gid];
    if (!grant || grant.revoked) return { error: 'invalid_grant' };
    if (grant.clientId !== clientId) return { error: 'invalid_grant' };
    if (token.exp <= now()) { delete state.tokens[hash]; save(); return { error: 'invalid_grant' }; }
    if (token.used) {
      // A rotated refresh token came back: assume it leaked and kill the whole grant.
      revokeGrant(grant.id);
      return { error: 'invalid_grant' };
    }
    token.used = true;
    const tokens = issueTokens(grant.id);
    save();
    return { tokens };
  }

  // Resolves an access token to { key, grantId } or null.
  function resolveAccessToken(accessToken) {
    const token = state.tokens[sha256(accessToken)];
    if (!token || token.type !== 'access' || token.exp <= now()) return null;
    const grant = state.grants[token.gid];
    if (!grant || grant.revoked) return null;
    const opened = open(grant.keyEnc);
    if (!opened) return null;
    grant.lastUsedAt = now();
    dirty = true; // flushed by the timer
    return { key: opened.k, grantId: grant.id, principal: grant.id };
  }

  function revokeGrant(id, silent) {
    const grant = state.grants[id];
    if (!grant || grant.revoked) return false;
    grant.revoked = true;
    grant.revokedAt = now();
    delete grant.keyEnc;
    for (const [hash, token] of Object.entries(state.tokens)) if (token.gid === id) delete state.tokens[hash];
    if (!silent) save(); else dirty = true;
    return true;
  }

  function revokeByToken(rawToken) {
    const token = state.tokens[sha256(rawToken)];
    if (!token) return false;
    return revokeGrant(token.gid);
  }

  function listGrantsForKey(key) {
    const keyHash = sha256(key);
    return Object.values(state.grants)
      .filter((g) => !g.revoked && g.keyHash === keyHash)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((g) => ({ id: g.id, client_name: g.clientName, created_at: new Date(g.createdAt).toISOString(), last_used_at: g.lastUsedAt ? new Date(g.lastUsedAt).toISOString() : null }));
  }

  function revokeGrantForKey(id, key) {
    const grant = state.grants[id];
    if (!grant || grant.revoked || grant.keyHash !== sha256(key)) return false;
    return revokeGrant(id);
  }

  // ---- daily spend per principal (grant id, or key hash for raw-key callers) ----
  function spentToday(principal) {
    const entry = state.spend[principal];
    return entry && entry.day === dayStamp() ? entry.credits : 0;
  }
  function addSpend(principal, credits) {
    const day = dayStamp();
    const entry = state.spend[principal];
    if (!entry || entry.day !== day) state.spend[principal] = { day, credits };
    else entry.credits += credits;
    dirty = true;
  }

  return {
    registerClient, getClient, createCode, takeCode, createGrant, rotateRefresh, resolveAccessToken,
    revokeGrant, revokeByToken, listGrantsForKey, revokeGrantForKey, spentToday, addSpend,
    seal, open, flush, sha256, stop: () => { timers.forEach(clearInterval); flush(); },
    _state: () => state,
    constants: { ACCESS_TTL_MS, REFRESH_TTL_MS, CODE_TTL_MS },
  };
}

module.exports = { createStore, sha256, randomToken, b64u };
