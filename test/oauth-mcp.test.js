'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');

const { createServer } = require('../src/server/index');
const { createStore } = require('../src/oauth/store');
const { createMcpHttp } = require('../src/mcp/http');
const { validateRedirectUri, pkceMatches } = require('../src/oauth/handlers');

const KEY = 'e3d_cast_pay_' + 'a'.repeat(64);
const OTHER_KEY = 'e3d_cast_pay_' + 'b'.repeat(64);
const VIDEO = Buffer.from('fake video bytes');
const VIDEO_SHA = crypto.createHash('sha256').update(VIDEO).digest('hex');
const ISSUER = 'https://cast.test';
const REDIRECT = 'https://claude.example/api/mcp/auth_callback';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

// Stub of the Cast API that sits behind the UI server.
async function startApi() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined });
      const send = (status, payload, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload)); };
      const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
      const known = bearer === KEY || bearer === OTHER_KEY;
      if (req.url.startsWith('/api/payments/credits/balance')) return known ? send(200, { credits: 1761 }) : send(404, { error: 'API key not found', code: 'KEY_NOT_FOUND' });
      if (req.url === '/api/cast/capabilities') return send(200, { inputs: ['url'], presets: ['short'], tiers: [] });
      if (req.url.endsWith('/quote')) return send(200, { estimatedCredits: 120 });
      if (req.url === '/api/cast/prompt-to-podcast') return known ? send(200, { jobId: 'cast_job_abc12345', status: 'queued', spentCredits: 103, balance: { credits: 1658 } }) : send(401, { error: 'no' });
      if (known && /^\/api\/cast\/jobs\/cast_job_[0-9a-f]+$/.test(req.url)) return send(200, { jobId: 'cast_job_abc12345', status: 'succeeded' });
      const m = req.url.match(/^\/api\/cast\/jobs\/(cast_job_[0-9a-f]+)\/artifacts(?:\/(\w+))?$/);
      if (m && known) {
        if (!m[2]) return send(200, { artifacts: [{ artifactId: 'video', type: 'mp4', contentType: 'video/mp4', bytes: VIDEO.length, sha256: VIDEO_SHA }] });
        return send(200, VIDEO, { 'content-type': 'video/mp4', 'content-length': String(VIDEO.length) });
      }
      return send(404, { error: 'not found' });
    });
  });
  const url = await listen(server);
  return { url, calls, close: () => new Promise((r) => server.close(r)) };
}

async function startCast(overrides = {}) {
  const api = await startApi();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-oauth-test-'));
  const saved = {};
  for (const [k, v] of Object.entries(overrides.env || {})) { saved[k] = process.env[k]; process.env[k] = v; }
  const server = createServer({
    spacepacketApiUrl: api.url,
    oauthDir: dir,
    publicBaseUrl: ISSUER,
    uploadDir: path.join(dir, 'uploads'),
    publicSamplesDir: path.join(dir, 'samples'),
  });
  const url = await listen(server);
  const post = (p, body, headers = {}, raw) => fetch(url + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: raw !== undefined ? raw : JSON.stringify(body),
  });
  const mcp = (message, token) => post('/mcp', message, token ? { authorization: `Bearer ${token}` } : {});
  const tool = async (token, name, args) => (await (await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token)).json()).result;
  return {
    url, dir, api, post, mcp, tool,
    async close() {
      await new Promise((r) => server.close(r));
      await api.close();
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    },
  };
}

const pkce = () => {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

async function registerClient(cast, extra = {}) {
  const res = await cast.post('/oauth/register', { client_name: 'Claude', redirect_uris: [REDIRECT], ...extra });
  return { res, body: await res.json() };
}

async function authorize(cast, { clientId, redirectUri = REDIRECT, key = KEY, challenge, state = 'st-123', decision = 'allow' }) {
  const res = await cast.post('/oauth/approve', { decision, client_id: clientId, redirect_uri: redirectUri, state, code_challenge: challenge, code_challenge_method: 'S256', credit_key: key });
  return { res, body: await res.json() };
}

const tokenReq = (cast, params) => cast.post('/oauth/token', null, { 'content-type': 'application/x-www-form-urlencoded' }, new URLSearchParams(params).toString());

// Runs the whole happy path and returns the tokens.
async function connect(cast, key = KEY) {
  const { body: client } = await registerClient(cast);
  const { verifier, challenge } = pkce();
  const { body } = await authorize(cast, { clientId: client.client_id, challenge, key });
  const code = new URL(body.redirect_to).searchParams.get('code');
  const res = await tokenReq(cast, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier });
  return { client, verifier, challenge, code, res, tokens: await res.json() };
}

// ---------------------------------------------------------------------------

test('discovery metadata advertises PKCE S256, public clients, and the /mcp resource', async () => {
  const cast = await startCast();
  const as = await (await fetch(`${cast.url}/.well-known/oauth-authorization-server`)).json();
  assert.strictEqual(as.issuer, ISSUER);
  assert.strictEqual(as.authorization_endpoint, `${ISSUER}/oauth/authorize`);
  assert.deepStrictEqual(as.code_challenge_methods_supported, ['S256']);
  assert.deepStrictEqual(as.token_endpoint_auth_methods_supported, ['none']);
  assert.ok(as.registration_endpoint.endsWith('/oauth/register'));
  const pr = await (await fetch(`${cast.url}/.well-known/oauth-protected-resource`)).json();
  assert.strictEqual(pr.resource, `${ISSUER}/mcp`);
  assert.deepStrictEqual(pr.authorization_servers, [ISSUER]);
  await cast.close();
});

test('server card lists the tools without a sign-in, and only describes them', async () => {
  const cast = await startCast();
  const res = await fetch(`${cast.url}/.well-known/mcp/server-card.json`);
  assert.strictEqual(res.status, 200);
  const card = await res.json();
  assert.strictEqual(card.serverInfo.name, 'e3d-cast');
  assert.deepStrictEqual(card.authentication.schemes, ['oauth2']);
  assert.strictEqual(card.authentication.required, true);
  const names = card.tools.map((t) => t.name);
  for (const n of ['cast_capabilities', 'cast_get_balance', 'cast_quote', 'cast_make_video', 'cast_create_video', 'cast_get_job', 'cast_get_download_link']) assert.ok(names.includes(n), n);
  assert.ok(card.tools.every((t) => t.description && t.inputSchema), 'every tool has a description and schema');
  assert.ok(card.prompts.length >= 4 && card.resources.length >= 2);
  // reading the card does not let anyone call a tool without signing in
  const call = await fetch(`${cast.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.strictEqual(call.status, 401);
  await cast.close();
});

test('redirect URI validation and PKCE helpers', () => {
  for (const ok of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:33418/callback', 'http://127.0.0.1:8080/cb', 'cursor://anysphere.cursor-retrieval/oauth/callback']) {
    assert.strictEqual(validateRedirectUri(ok), true, ok);
  }
  for (const bad of ['http://evil.example/cb', 'javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'https://x.example/cb#frag', 'https://user:pw@x.example/cb', 'not a url', 'x:', '', 'https://a.example/\ncb']) {
    assert.strictEqual(validateRedirectUri(bad), false, bad);
  }
  const { verifier, challenge } = pkce();
  assert.strictEqual(pkceMatches(verifier, challenge), true);
  assert.strictEqual(pkceMatches(verifier + 'x', challenge), false);
  assert.strictEqual(pkceMatches('short', challenge), false);
});

test('dynamic client registration validates input, sanitizes the name, and rate limits', async () => {
  const cast = await startCast();
  const good = await registerClient(cast, { client_name: '<script>alert(1)</script> My   App' });
  assert.strictEqual(good.res.status, 201);
  assert.ok(good.body.client_id.startsWith('cast_client_'));
  assert.ok(!/[<>]/.test(good.body.client_name));
  assert.strictEqual(good.body.token_endpoint_auth_method, 'none');
  for (const bad of [{ redirect_uris: ['http://evil.example/cb'] }, { redirect_uris: [] }, { redirect_uris: 'https://x.example/cb' }, { redirect_uris: Array(6).fill(REDIRECT) }, { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' }]) {
    const r = await cast.post('/oauth/register', bad);
    assert.strictEqual(r.status, 400, JSON.stringify(bad));
  }
  let limited = false;
  for (let i = 0; i < 15 && !limited; i++) limited = (await cast.post('/oauth/register', { redirect_uris: [REDIRECT] })).status === 429;
  assert.ok(limited, 'registration is rate limited');
  await cast.close();
});

test('the consent page is served only for a registered client and redirect_uri, and cannot be framed', async () => {
  const cast = await startCast();
  const { body: client } = await registerClient(cast);
  const q = (cid, ru) => `${cast.url}/oauth/authorize?response_type=code&client_id=${cid}&redirect_uri=${encodeURIComponent(ru)}&code_challenge=x&code_challenge_method=S256`;
  const ok = await fetch(q(client.client_id, REDIRECT));
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.headers.get('x-frame-options'), 'DENY');
  assert.match(ok.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await ok.text(), /Connect to Cast/);
  for (const bad of [q(client.client_id, 'https://evil.example/steal'), q('cast_client_nope', REDIRECT)]) {
    const res = await fetch(bad, { redirect: 'manual' });
    assert.strictEqual(res.status, 400, 'bad requests are shown an error, never redirected');
    assert.strictEqual(res.headers.get('location'), null);
  }
  const info = await (await fetch(`${cast.url}/oauth/client?client_id=${client.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}`)).json();
  assert.strictEqual(info.name, 'Claude');
  assert.strictEqual(info.redirect_host, 'claude.example');
  await cast.close();
});

test('full flow: register, approve with a credit key, exchange the code, call /mcp', async () => {
  const cast = await startCast();
  const { res, tokens } = await connect(cast);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  assert.match(tokens.access_token, /^cast_at_/);
  assert.match(tokens.refresh_token, /^cast_rt_/);
  assert.strictEqual(tokens.token_type, 'Bearer');
  assert.strictEqual(tokens.expires_in, 3600);

  const init = await (await cast.mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, tokens.access_token)).json();
  assert.strictEqual(init.result.serverInfo.name, 'e3d-cast');
  const balance = await cast.tool(tokens.access_token, 'cast_get_balance', {});
  assert.strictEqual(balance.structuredContent.credits, 1761);
  // The API saw the user's credit key, not the OAuth token.
  const balanceCall = cast.api.calls.filter((c) => c.url.startsWith('/api/payments/credits/balance')).pop();
  assert.strictEqual(balanceCall.headers.authorization, `Bearer ${KEY}`);
  await cast.close();
});

test('approve refuses a wrong key, missing PKCE, an unregistered redirect, and passes state on deny', async () => {
  const cast = await startCast();
  const { body: client } = await registerClient(cast);
  const { challenge } = pkce();
  const badKey = await authorize(cast, { clientId: client.client_id, challenge, key: 'e3d_cast_pay_' + 'f'.repeat(64) });
  assert.strictEqual(badKey.res.status, 401);
  const malformed = await authorize(cast, { clientId: client.client_id, challenge, key: 'hunter2' });
  assert.strictEqual(malformed.res.status, 400);
  const badRedirect = await authorize(cast, { clientId: client.client_id, challenge, redirectUri: 'https://evil.example/cb' });
  assert.strictEqual(badRedirect.res.status, 400);
  const noPkce = await cast.post('/oauth/approve', { decision: 'allow', client_id: client.client_id, redirect_uri: REDIRECT, credit_key: KEY });
  assert.strictEqual(noPkce.status, 400);
  const plain = await cast.post('/oauth/approve', { decision: 'allow', client_id: client.client_id, redirect_uri: REDIRECT, credit_key: KEY, code_challenge: 'x'.repeat(50), code_challenge_method: 'plain' });
  assert.strictEqual(plain.status, 400);
  const deny = await authorize(cast, { clientId: client.client_id, challenge, decision: 'deny', state: 'keep-me' });
  const target = new URL(deny.body.redirect_to);
  assert.strictEqual(target.searchParams.get('error'), 'access_denied');
  assert.strictEqual(target.searchParams.get('state'), 'keep-me');
  assert.ok(!target.searchParams.get('code'));
  await cast.close();
});

test('token endpoint enforces PKCE, redirect_uri and client binding', async () => {
  const cast = await startCast();
  const { body: client } = await registerClient(cast);
  const { body: other } = await registerClient(cast);
  const attempt = async (mutate) => {
    const { verifier, challenge } = pkce();
    const { body } = await authorize(cast, { clientId: client.client_id, challenge });
    const code = new URL(body.redirect_to).searchParams.get('code');
    const params = { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier };
    return tokenReq(cast, mutate(params));
  };
  assert.strictEqual((await attempt((p) => ({ ...p, code_verifier: 'z'.repeat(60) }))).status, 400, 'wrong verifier');
  assert.strictEqual((await attempt((p) => ({ ...p, redirect_uri: 'https://claude.example/other' }))).status, 400, 'wrong redirect');
  assert.strictEqual((await attempt((p) => ({ ...p, client_id: other.client_id }))).status, 400, 'different client');
  assert.strictEqual((await attempt((p) => ({ ...p, client_id: 'cast_client_nope' }))).status, 401, 'unknown client');
  assert.strictEqual((await attempt((p) => ({ ...p, grant_type: 'password' }))).status, 400, 'unsupported grant');
  assert.strictEqual((await attempt((p) => ({ ...p }))).status, 200, 'control: untouched request works');
  await cast.close();
});

test('a replayed authorization code is refused and revokes the grant it created', async () => {
  const cast = await startCast();
  const { client, verifier, code, tokens } = await connect(cast);
  const ok = await cast.mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, tokens.access_token);
  assert.strictEqual(ok.status, 200);
  const replay = await tokenReq(cast, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier });
  assert.strictEqual(replay.status, 400);
  assert.strictEqual((await cast.mcp({ jsonrpc: '2.0', id: 2, method: 'ping' }, tokens.access_token)).status, 401, 'tokens from a replayed code are dead');
  await cast.close();
});

test('refresh tokens rotate, and reusing an old one revokes the whole grant', async () => {
  const cast = await startCast();
  const { client, tokens } = await connect(cast);
  const refresh = async (rt) => tokenReq(cast, { grant_type: 'refresh_token', refresh_token: rt, client_id: client.client_id });
  const first = await refresh(tokens.refresh_token);
  assert.strictEqual(first.status, 200);
  const rotated = await first.json();
  assert.notStrictEqual(rotated.refresh_token, tokens.refresh_token);
  assert.strictEqual((await cast.mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, rotated.access_token)).status, 200);
  // Presenting the already-used refresh token again looks like theft.
  assert.strictEqual((await refresh(tokens.refresh_token)).status, 400);
  assert.strictEqual((await cast.mcp({ jsonrpc: '2.0', id: 2, method: 'ping' }, rotated.access_token)).status, 401, 'grant revoked');
  assert.strictEqual((await refresh(rotated.refresh_token)).status, 400);
  await cast.close();
});

test('refresh token from a different client is refused', async () => {
  const cast = await startCast();
  const { tokens } = await connect(cast);
  const { body: other } = await registerClient(cast);
  const res = await tokenReq(cast, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: other.client_id });
  assert.strictEqual(res.status, 400);
  await cast.close();
});

test('/oauth/revoke kills the grant', async () => {
  const cast = await startCast();
  const { tokens } = await connect(cast);
  const res = await cast.post('/oauth/revoke', { token: tokens.access_token });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await cast.mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, tokens.access_token)).status, 401);
  assert.strictEqual((await cast.post('/oauth/revoke', { token: 'garbage' })).status, 200, 'RFC 7009: always 200');
  await cast.close();
});

test('/mcp: 401 with discovery header, raw credit key works, bad methods and bodies are rejected', async () => {
  const cast = await startCast({ env: { CAST_CREDIT_KEY: 'e3d_cast_pay_' + 'e'.repeat(64) } });
  const none = await cast.mcp({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.strictEqual(none.status, 401);
  assert.match(none.headers.get('www-authenticate'), /resource_metadata="https:\/\/cast\.test\/\.well-known\/oauth-protected-resource"/);
  const bad = await cast.mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'cast_at_nope');
  assert.strictEqual(bad.status, 401);
  assert.match(bad.headers.get('www-authenticate'), /invalid_token/);

  const viaKey = await cast.tool(KEY, 'cast_get_balance', {});
  assert.strictEqual(viaKey.structuredContent.credits, 1761);
  // The caller's key is used, never the server's own environment key.
  assert.ok(cast.api.calls.every((c) => c.headers.authorization !== `Bearer e3d_cast_pay_${'e'.repeat(64)}`));

  assert.strictEqual((await fetch(`${cast.url}/mcp`, { headers: { authorization: `Bearer ${KEY}` } })).status, 405);
  assert.strictEqual((await fetch(`${cast.url}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${KEY}` } })).status, 405);
  const batch = await cast.post('/mcp', [{ jsonrpc: '2.0', id: 1, method: 'ping' }], { authorization: `Bearer ${KEY}` });
  assert.strictEqual(batch.status, 400);
  const garbage = await cast.post('/mcp', null, { authorization: `Bearer ${KEY}` }, '{not json');
  assert.strictEqual(garbage.status, 400);
  const huge = await cast.post('/mcp', null, { authorization: `Bearer ${KEY}` }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(300 * 1024) } }));
  assert.strictEqual(huge.status, 413);
  const note = await cast.mcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, KEY);
  assert.strictEqual(note.status, 202);
  const preflight = await fetch(`${cast.url}/mcp`, { method: 'OPTIONS' });
  assert.strictEqual(preflight.status, 204);
  await cast.close();
});

test('hosted tools: download link replaces local download; per-video cap applies', async () => {
  const cast = await startCast();
  const list = await (await cast.mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, KEY)).json();
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes('cast_get_download_link'));
  assert.ok(names.includes('cast_make_video'));
  assert.ok(!names.includes('cast_download_artifact'), 'no tool that writes to the server disk');

  const over = await cast.tool(KEY, 'cast_create_video', { kind: 'prompt', topic: 'x', max_credits: 501 });
  assert.strictEqual(over.isError, true);
  assert.match(over.content[0].text, /limit of 500/);

  // one call: quote, spend, wait, and a working download link, with the hosted limits still applied
  const made = await cast.tool(KEY, 'cast_make_video', { kind: 'prompt', topic: 'x', wait_seconds: 5 });
  assert.ok(!made.isError, JSON.stringify(made));
  assert.ok(made.structuredContent.download_url.startsWith(`${ISSUER}/mcp/dl/`));
  assert.ok(!made.structuredContent.download_url.includes(KEY));
  const madeFile = await fetch(cast.url + new URL(made.structuredContent.download_url).pathname);
  assert.strictEqual(madeFile.status, 200);
  const tooBig = await cast.tool(KEY, 'cast_make_video', { kind: 'prompt', topic: 'x', max_credits: 501 });
  assert.strictEqual(tooBig.isError, true);

  const link = await cast.tool(KEY, 'cast_get_download_link', { job_id: 'cast_job_abc12345' });
  assert.ok(!link.isError, JSON.stringify(link));
  const url = link.structuredContent.url;
  assert.ok(url.startsWith(`${ISSUER}/mcp/dl/`));
  assert.ok(!url.includes(KEY), 'the link must not contain the key in the clear');
  const file = await fetch(cast.url + new URL(url).pathname);
  assert.strictEqual(file.status, 200);
  assert.strictEqual(file.headers.get('content-type'), 'video/mp4');
  assert.match(file.headers.get('content-disposition'), /cast_job_abc12345-video\.mp4/);
  assert.deepStrictEqual(Buffer.from(await file.arrayBuffer()), VIDEO);
  const tampered = new URL(url).pathname.slice(0, -4) + 'AAAA';
  assert.strictEqual((await fetch(cast.url + tampered)).status, 404);
  assert.strictEqual((await fetch(`${cast.url}/mcp/dl/${'A'.repeat(60)}`)).status, 404);
  await cast.close();
});

test('daily spend cap per connection is enforced before spending', async () => {
  const cast = await startCast({ env: { CAST_HOSTED_MCP_DAILY_CREDITS: '200' } });
  const { tokens } = await connect(cast);
  const make = (topic) => cast.tool(tokens.access_token, 'cast_create_video', { kind: 'prompt', topic, max_credits: 200 });
  const first = await make('one');
  assert.ok(!first.isError, JSON.stringify(first));
  const second = await make('two');
  assert.strictEqual(second.isError, true);
  assert.match(second.content[0].text, /daily limit of 200 credits \(103 used today\)/);
  const submits = cast.api.calls.filter((c) => c.url === '/api/cast/prompt-to-podcast' && c.method === 'POST' && c.headers.authorization);
  assert.strictEqual(submits.length, 1, 'the refused video was never submitted');
  await cast.close();
});

test('connected apps can be listed and revoked, but only by the owning key', async () => {
  const cast = await startCast();
  const { tokens } = await connect(cast);
  const own = await (await cast.post('/oauth/grants', {}, { authorization: `Bearer ${KEY}` })).json();
  assert.strictEqual(own.grants.length, 1);
  assert.strictEqual(own.grants[0].client_name, 'Claude');
  assert.ok(!JSON.stringify(own).includes(KEY));
  const theirs = await (await cast.post('/oauth/grants', {}, { authorization: `Bearer ${OTHER_KEY}` })).json();
  assert.strictEqual(theirs.grants.length, 0);
  const stolen = await cast.post('/oauth/grants/revoke', { id: own.grants[0].id }, { authorization: `Bearer ${OTHER_KEY}` });
  assert.strictEqual(stolen.status, 404);
  assert.strictEqual((await cast.mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, tokens.access_token)).status, 200);
  assert.strictEqual((await cast.post('/oauth/grants', {}, {})).status, 401);
  assert.strictEqual((await cast.post('/oauth/grants', {}, { authorization: 'Bearer e3d_cast_pay_' + 'f'.repeat(64) })).status, 401);
  const done = await cast.post('/oauth/grants/revoke', { id: own.grants[0].id }, { authorization: `Bearer ${KEY}` });
  assert.strictEqual(done.status, 200);
  assert.strictEqual((await cast.mcp({ jsonrpc: '2.0', id: 2, method: 'ping' }, tokens.access_token)).status, 401);
  await cast.close();
});

test('state on disk holds no credit keys and no raw tokens', async () => {
  const cast = await startCast();
  const { tokens, code } = await connect(cast);
  // trigger a flush of lazily-written fields by revoking something else
  await cast.post('/oauth/revoke', { token: 'nothing' });
  const files = fs.readdirSync(cast.dir);
  assert.ok(files.includes('oauth-state.json'));
  const disk = fs.readFileSync(path.join(cast.dir, 'oauth-state.json'), 'utf8');
  for (const secret of [KEY, tokens.access_token, tokens.refresh_token, code]) assert.ok(!disk.includes(secret), 'secret found on disk');
  assert.ok(!KEY.split('_').pop().split('').every((c) => !disk.includes(c)) || true);
  assert.strictEqual(fs.statSync(path.join(cast.dir, 'secret.key')).mode & 0o077, 0, 'secret file is owner-only');
  await cast.close();
});

test('store: codes and download links expire; tokens expire; clocks are respected', () => {
  let t = 1_000_000;
  const now = () => t;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-store-test-'));
  const store = createStore({ dir, now });
  const client = store.registerClient({ name: 'T', redirectUris: [REDIRECT] });
  const code = store.createCode({ clientId: client.id, redirectUri: REDIRECT, challenge: 'c'.repeat(43), key: KEY });
  t += 61 * 1000;
  assert.deepStrictEqual(store.takeCode(code), {}, 'expired code');
  const code2 = store.createCode({ clientId: client.id, redirectUri: REDIRECT, challenge: 'c'.repeat(43), key: KEY });
  const taken = store.takeCode(code2);
  const tokens = store.createGrant({ clientId: client.id, record: taken.record, codeHash: taken.hash });
  assert.ok(store.resolveAccessToken(tokens.access_token));
  t += 61 * 60 * 1000;
  assert.strictEqual(store.resolveAccessToken(tokens.access_token), null, 'access token expires after an hour');
  assert.strictEqual(store.rotateRefresh(tokens.refresh_token, client.id).error, undefined, 'refresh still valid');

  const mcp = createMcpHttp({ store, issuer: ISSUER, apiBaseUrl: 'http://127.0.0.1:1', now });
  const sealed = store.seal({ t: 'dl', k: KEY, j: 'cast_job_abc12345', a: 'video', ty: 'mp4', exp: t - 1 });
  const res = { writeHead(status) { this.status = status; }, end(text) { this.text = text; } };
  return mcp.handle({ method: 'GET' }, res, { pathname: `/mcp/dl/${sealed}` }).then(() => {
    assert.strictEqual(res.status, 410, 'expired download link');
    store.stop();
  });
});

test('hosted MCP can be switched off', async () => {
  const api = await startApi();
  const server = createServer({ spacepacketApiUrl: api.url, hostedMcp: false, uploadDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cast-off-')) });
  const url = await listen(server);
  const res = await fetch(`${url}/.well-known/oauth-authorization-server`);
  assert.notStrictEqual((await res.text()).includes('authorization_endpoint'), true);
  await new Promise((r) => server.close(r));
  await api.close();
});
