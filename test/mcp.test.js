'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const test = require('node:test');

const { createServer } = require('../src/mcp/server');

const KEY = 'e3d_cast_pay_' + 'c'.repeat(64);
const VIDEO = Buffer.from('not really a video, but bytes are bytes');
const VIDEO_SHA = crypto.createHash('sha256').update(VIDEO).digest('hex');

// A stub Cast API that records every request.
async function startStub(overrides = {}) {
  const calls = [];
  const state = { jobStatuses: ['queued', 'running', 'succeeded'], sha: VIDEO_SHA, estimate: 120 };
  Object.assign(state, overrides);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined };
      calls.push(entry);
      const send = (status, payload, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
      };
      const authed = req.headers.authorization === `Bearer ${KEY}`;
      if (req.url === '/api/cast/capabilities') {
        return send(200, { inputs: ['upload', 'url', 'transcript'], presets: ['short'], tiers: [{ id: 'starter', maxTranscriptChars: 20000, concurrency: 1, watermarked: false, retentionHours: 168, maxOutputDurationSeconds: 600 }], promptToPodcast: { cardOccasions: ['birthday'] }, ...(state.welcomeOffer ? { welcomeOffer: state.welcomeOffer } : {}) });
      }
      if (req.url.startsWith('/api/payments/credits/balance')) {
        return authed ? send(200, { credits: 1761 }) : send(404, { error: 'API key not found', code: 'KEY_NOT_FOUND' });
      }
      if (req.url.endsWith('/quote')) return send(200, { estimatedCredits: state.estimate, note: 'Estimate only' });
      if (req.url === '/api/cast/prompt-to-podcast' || req.url === '/api/cast/jobs') {
        if (!authed) return send(401, { error: 'Missing Authorization header or X-Payment-Key', code: 'MISSING_KEY' });
        if (state.submitError) return send(state.submitError.status, state.submitError.body);
        return send(200, { jobId: 'cast_job_abc12345', status: 'queued', spentCredits: 103, balance: { credits: 1658 }, estimatedDurationSeconds: 60, generatedText: 'Title: Hi\nHost: Hello' });
      }
      const job = req.url.match(/^\/api\/cast\/jobs\/(cast_job_[0-9a-f]+)(\/artifacts(?:\/(\w+))?)?$/);
      if (job && req.method === 'GET') {
        if (!authed) return send(401, { error: 'unauthorized' });
        if (!job[2]) {
          const status = state.jobStatuses.length > 1 ? state.jobStatuses.shift() : state.jobStatuses[0];
          return send(200, { jobId: job[1], status });
        }
        if (!job[3]) {
          return send(200, { artifacts: [{ artifactId: 'video', type: 'mp4', contentType: 'video/mp4', bytes: VIDEO.length, sha256: state.sha, expiresAt: '2026-12-12T00:00:00Z' }] });
        }
        return send(200, VIDEO, { 'content-type': 'video/mp4' });
      }
      if (req.url === '/ui-api/uploads' && req.method === 'POST') {
        return send(201, { uploadId: 'cast_upload_' + 'a'.repeat(16 + calls.filter((c) => c.url === '/ui-api/uploads').length), fileName: entry.body.fileName, sizeBytes: Buffer.from(entry.body.dataBase64, 'base64').length });
      }
      if (req.url === '/redirect') return send(302, '', { location: 'http://evil.example/steal' });
      return send(404, { error: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { calls, state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function harness(stub, env = {}) {
  const sent = [];
  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-mcp-test-'));
  const server = createServer({
    env: { CAST_API_URL: stub.url, CAST_CREDIT_KEY: KEY, CAST_MCP_DOWNLOAD_DIR: downloadDir, CAST_MCP_POLL_MS: '30', ...env },
    write: (m) => sent.push(m),
  });
  let nextId = 1;
  const rpc = async (method, params) => {
    const id = nextId++;
    await server.handle({ jsonrpc: '2.0', id, method, params });
    return sent.find((m) => m.id === id);
  };
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  return { rpc, call, downloadDir, sent };
}

const textOf = (result) => result.content.map((c) => c.text).join('\n');

test('initialize negotiates protocol and tools/list exposes the tools with annotations', async () => {
  const stub = await startStub();
  const h = harness(stub);
  const init = await h.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.strictEqual(init.result.protocolVersion, '2025-03-26');
  assert.strictEqual(init.result.serverInfo.name, 'e3d-cast');
  const unknown = await h.rpc('initialize', { protocolVersion: '1999-01-01' });
  assert.strictEqual(unknown.result.protocolVersion, '2025-06-18');
  const list = await h.rpc('tools/list');
  const names = list.result.tools.map((t) => t.name).sort();
  assert.deepStrictEqual(names, ['cast_capabilities', 'cast_create_video', 'cast_download_artifact', 'cast_get_balance', 'cast_get_job', 'cast_make_video', 'cast_quote']);
  const create = list.result.tools.find((t) => t.name === 'cast_create_video');
  assert.strictEqual(create.annotations.readOnlyHint, false);
  assert.ok(create.inputSchema.required.includes('max_credits'));
  assert.strictEqual(list.result.tools.find((t) => t.name === 'cast_quote').annotations.readOnlyHint, true);
  assert.strictEqual((await h.rpc('nope')).error.code, -32601);
  await stub.close();
});

test('cast_capabilities advertises the free first video only when the offer is available', async () => {
  const off = await startStub();
  const hOff = harness(off, { CAST_CREDIT_KEY: '' });
  assert.strictEqual((await hOff.call('cast_capabilities', {})).structuredContent.free_first_video, undefined);
  await off.close();
  const capped = await startStub({ welcomeOffer: { available: false, reason: 'cap_reached', credits: 150 } });
  assert.strictEqual((await harness(capped, { CAST_CREDIT_KEY: '' }).call('cast_capabilities', {})).structuredContent.free_first_video, undefined);
  await capped.close();
  const on = await startStub({ welcomeOffer: { available: true, credits: 150 } });
  const data = (await harness(on, { CAST_CREDIT_KEY: '' }).call('cast_capabilities', {})).structuredContent;
  assert.strictEqual(data.free_first_video.available, true);
  assert.strictEqual(data.free_first_video.credits, 150);
  await on.close();
});

test('quote works without a credit key and never sends an Authorization header', async () => {
  const stub = await startStub();
  const h = harness(stub, { CAST_CREDIT_KEY: '' });
  const result = await h.call('cast_quote', { kind: 'card', topic: 'for Sam', occasion: 'birthday' });
  assert.ok(!result.isError);
  assert.strictEqual(result.structuredContent.estimated_credits, 120);
  const call = stub.calls.find((c) => c.url.endsWith('/quote'));
  assert.strictEqual(call.url, '/api/cast/prompt-to-podcast/quote');
  assert.strictEqual(call.headers.authorization, undefined);
  assert.strictEqual(call.body.cardOccasion, 'birthday');
  await stub.close();
});

test('create refuses before spending when the quote is above max_credits', async () => {
  const stub = await startStub({ estimate: 500 });
  const h = harness(stub);
  const result = await h.call('cast_create_video', { kind: 'prompt', topic: 'x', max_credits: 200 });
  assert.strictEqual(result.isError, true);
  assert.match(textOf(result), /Nothing spent/);
  assert.ok(!stub.calls.some((c) => c.url === '/api/cast/prompt-to-podcast'), 'must not submit');
  await stub.close();
});

test('create enforces the server-side hard cap and requires max_credits', async () => {
  const stub = await startStub();
  const h = harness(stub, { CAST_MCP_MAX_CREDITS: '300' });
  const over = await h.call('cast_create_video', { kind: 'prompt', topic: 'x', max_credits: 301 });
  assert.match(textOf(over), /above this server's limit of 300/);
  const missing = await h.call('cast_create_video', { kind: 'prompt', topic: 'x' });
  assert.match(textOf(missing), /max_credits is required/);
  assert.strictEqual(stub.calls.length, 0, 'no network calls for invalid requests');
  await stub.close();
});

test('create without a key, and in read-only mode, spends nothing', async () => {
  const stub = await startStub();
  const noKey = await harness(stub, { CAST_CREDIT_KEY: '' }).call('cast_create_video', { kind: 'prompt', topic: 'x', max_credits: 200 });
  assert.match(textOf(noKey), /No credit key configured/);
  const ro = await harness(stub, { CAST_MCP_READ_ONLY: '1' }).call('cast_create_video', { kind: 'prompt', topic: 'x', max_credits: 200 });
  assert.match(textOf(ro), /read-only/);
  assert.ok(!stub.calls.some((c) => c.method === 'POST' && !c.url.endsWith('/quote')));
  await stub.close();
});

test('create sends bearer auth, an idempotency key, and the transcript in both places', async () => {
  const stub = await startStub();
  const h = harness(stub);
  const result = await h.call('cast_create_video', { kind: 'transcript', transcript: 'Host: Hi\nGuest: Hello', max_credits: 200, title: 'T' });
  assert.ok(!result.isError, textOf(result));
  assert.strictEqual(result.structuredContent.job_id, 'cast_job_abc12345');
  assert.strictEqual(result.structuredContent.spent_credits, 103);
  const submit = stub.calls.find((c) => c.url === '/api/cast/jobs' && c.method === 'POST');
  assert.strictEqual(submit.headers.authorization, `Bearer ${KEY}`);
  assert.match(submit.headers['idempotency-key'], /^mcp-[0-9a-f]{24}$/);
  assert.strictEqual(submit.body.input.text, 'Host: Hi\nGuest: Hello');
  assert.strictEqual(submit.body.options.transcriptText, 'Host: Hi\nGuest: Hello', 'worker renders options.transcriptText');
  assert.strictEqual(submit.body.options.dryRun, false);
  assert.strictEqual(submit.body.options.publish, false);
  assert.strictEqual(submit.body.options.archiveToIpfs, false);
  // The key must not leak into the tool output.
  assert.ok(!JSON.stringify(result).includes(KEY));
  await stub.close();
});

test('identical retries reuse the idempotency key; an explicit key wins', async () => {
  const stub = await startStub();
  const h = harness(stub);
  await h.call('cast_create_video', { kind: 'prompt', topic: 'same', max_credits: 200 });
  await h.call('cast_create_video', { kind: 'prompt', topic: 'same', max_credits: 200 });
  await h.call('cast_create_video', { kind: 'prompt', topic: 'same', max_credits: 200, idempotency_key: 'my-explicit-key-1' });
  const keys = stub.calls.filter((c) => c.url === '/api/cast/prompt-to-podcast').map((c) => c.headers['idempotency-key']);
  assert.strictEqual(keys[0], keys[1]);
  assert.strictEqual(keys[2], 'my-explicit-key-1');
  await stub.close();
});

test('card jobs send the occasion and never an email address', async () => {
  const stub = await startStub();
  const h = harness(stub);
  await h.call('cast_create_video', { kind: 'card', topic: 'for Sam', occasion: 'congratulations', max_credits: 200 });
  const submit = stub.calls.find((c) => c.url === '/api/cast/prompt-to-podcast');
  assert.strictEqual(submit.body.cardOccasion, 'congratulations');
  assert.ok(!('recipientEmail' in submit.body));
  const schema = (await h.rpc('tools/list')).result.tools.find((t) => t.name === 'cast_create_video').inputSchema;
  assert.ok(!('recipient_email' in schema.properties));
  await stub.close();
});

test('API errors are returned as tool errors with the key scrubbed', async () => {
  const stub = await startStub({ submitError: { status: 402, body: { error: `Insufficient credits for ${KEY}`, code: 'INSUFFICIENT_CREDITS' } } });
  const h = harness(stub);
  const result = await h.call('cast_create_video', { kind: 'prompt', topic: 'x', max_credits: 200 });
  assert.strictEqual(result.isError, true);
  assert.ok(!textOf(result).includes(KEY), 'key must be scrubbed from errors');
  assert.match(textOf(result), /Buy credits at/);
  const badKey = await harness(stub, { CAST_CREDIT_KEY: 'e3d_cast_pay_' + 'd'.repeat(64) }).call('cast_get_balance', {});
  assert.match(textOf(badKey), /Check CAST_CREDIT_KEY/);
  await stub.close();
});

test('balance reports credits and points to the account page', async () => {
  const stub = await startStub();
  const result = await harness(stub).call('cast_get_balance', {});
  assert.strictEqual(result.structuredContent.credits, 1761);
  assert.match(textOf(result), /account\.html/);
  await stub.close();
});

test('cast_get_job waits for completion and lists artifacts', async () => {
  const stub = await startStub({ jobStatuses: ['queued', 'running', 'succeeded'] });
  const h = harness(stub);
  const result = await h.call('cast_get_job', { job_id: 'cast_job_abc12345', wait_seconds: 20 });
  assert.strictEqual(result.structuredContent.status, 'succeeded');
  assert.strictEqual(result.structuredContent.artifacts[0].artifact_id, 'video');
  const bad = await h.call('cast_get_job', { job_id: '../../etc/passwd' });
  assert.strictEqual(bad.isError, true);
  await stub.close();
});

test('cast_get_job without waiting returns the current status immediately', async () => {
  const stub = await startStub({ jobStatuses: ['running'] });
  const started = Date.now();
  const result = await harness(stub).call('cast_get_job', { job_id: 'cast_job_abc12345' });
  assert.strictEqual(result.structuredContent.status, 'running');
  assert.ok(Date.now() - started < 2000);
  await stub.close();
});

test('download saves the file, verifies SHA-256, and stays inside the download dir', async () => {
  const stub = await startStub();
  const h = harness(stub);
  const result = await h.call('cast_download_artifact', { job_id: 'cast_job_abc12345' });
  assert.ok(!result.isError, textOf(result));
  const saved = result.structuredContent.path;
  assert.strictEqual(path.dirname(saved), h.downloadDir);
  assert.match(path.basename(saved), /^cast_job_abc12345-video\.mp4$/);
  assert.deepStrictEqual(fs.readFileSync(saved), VIDEO);
  assert.ok(!fs.existsSync(`${saved}.part`));
  for (const evil of [{ job_id: 'cast_job_abc12345', artifact_id: '../../x' }, { job_id: 'cast_job_../x' }]) {
    assert.strictEqual((await h.call('cast_download_artifact', evil)).isError, true);
  }
  await stub.close();
});

test('download discards a file whose hash does not match', async () => {
  const stub = await startStub({ sha: 'f'.repeat(64) });
  const h = harness(stub);
  const result = await h.call('cast_download_artifact', { job_id: 'cast_job_abc12345' });
  assert.strictEqual(result.isError, true);
  assert.match(textOf(result), /SHA-256/);
  assert.deepStrictEqual(fs.readdirSync(h.downloadDir), []);
  await stub.close();
});

test('redirects are never followed, so the key cannot be sent to another host', async () => {
  const { createClient } = require('../src/mcp/client');
  const stub = await startStub();
  const client = createClient({ baseUrl: stub.url, key: KEY });
  await assert.rejects(() => client.json('/redirect', { auth: true }), /Could not reach Cast/);
  assert.ok(!stub.calls.some((c) => c.url.includes('evil')));
  assert.throws(() => createClient({ baseUrl: 'http://example.com' }), /https/);
  await stub.close();
});

test('stdio smoke: a real child process speaks newline-delimited JSON-RPC', async () => {
  const stub = await startStub();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'e3d-cast-mcp.js')], {
    env: { ...process.env, CAST_API_URL: stub.url, CAST_CREDIT_KEY: KEY, CAST_MCP_DOWNLOAD_DIR: os.tmpdir() },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  let stderr = '';
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) { lines.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cast_get_balance', arguments: {} } })}\n`);
  child.stdin.write('this is not json\n');
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  assert.strictEqual(lines.find((m) => m.id === 1).result.serverInfo.name, 'e3d-cast');
  assert.strictEqual(lines.find((m) => m.id === 2).result.structuredContent.credits, 1761);
  assert.strictEqual(lines.find((m) => m.id === null).error.code, -32700);
  assert.ok(lines.every((m) => m.jsonrpc === '2.0'), 'stdout carries only protocol messages');
  assert.ok(!stderr.includes(KEY), 'the key never appears in logs');
  assert.match(stderr, /credit key set/);
  await stub.close();
});

test('music video from a local audio file: uploads, then creates a music_space job', async () => {
  const stub = await startStub({ estimate: 350 });
  const h = harness(stub);
  const file = path.join(h.downloadDir, 'track.mp3');
  fs.writeFileSync(file, Buffer.from('fake mp3 bytes'));
  const quote = await h.call('cast_quote', { kind: 'audio_file', path: file, preset: 'music_space' });
  assert.ok(!quote.isError, textOf(quote));
  assert.ok(!stub.calls.some((c) => c.url === '/ui-api/uploads'), 'a quote must not upload');
  const result = await h.call('cast_create_video', { kind: 'audio_file', path: file, preset: 'music_space', max_credits: 400 });
  assert.ok(!result.isError, textOf(result));
  const up = stub.calls.find((c) => c.url === '/ui-api/uploads');
  assert.strictEqual(up.body.fileName, 'track.mp3');
  assert.strictEqual(up.body.contentType, 'audio/mpeg');
  const submit = stub.calls.find((c) => c.url === '/api/cast/jobs');
  assert.strictEqual(submit.body.preset, 'music_space');
  assert.strictEqual(submit.body.input.kind, 'upload');
  assert.match(submit.body.input.uploadId, /^cast_upload_[a-zA-Z0-9_-]+$/);
  await stub.close();
});

test('audio_file is refused with a helpful error for a bad path, a bad type, or the hosted server', async () => {
  const stub = await startStub();
  const h = harness(stub);
  const missing = await h.call('cast_quote', { kind: 'audio_file', path: '/no/such/file.mp3', preset: 'music_space' });
  assert.match(textOf(missing), /not found/);
  const bad = path.join(h.downloadDir, 'notes.txt');
  fs.writeFileSync(bad, 'x');
  assert.match(textOf(await h.call('cast_quote', { kind: 'audio_file', path: bad })), /unsupported audio type/);
  const { buildQuote } = require('../src/mcp/tools');
  assert.throws(() => buildQuote({ kind: 'audio_file', path: bad }, { hosted: true }), /local MCP server/);
  assert.ok(!stub.calls.some((c) => c.url === '/ui-api/uploads'));
  await stub.close();
});

test('backdrop is passed through for transcript videos and rejected for music_space or bad values', async () => {
  const stub = await startStub();
  const h = harness(stub);
  const ok = await h.call('cast_create_video', { kind: 'transcript', transcript: 'Host: hi\nGuest: hello', backdrop: 'nasa', max_credits: 300 });
  assert.ok(!ok.isError, textOf(ok));
  assert.strictEqual(stub.calls.find((c) => c.url === '/api/cast/jobs').body.options.backdrop, 'nasa');
  assert.match(textOf(await h.call('cast_quote', { kind: 'transcript', transcript: 'x', backdrop: 'disco' })), /backdrop must be one of/);
  assert.match(textOf(await h.call('cast_quote', { kind: 'url', url: 'https://e.com/a.mp3', preset: 'music_space', backdrop: 'nasa' })), /does not apply to music_space/);
  await stub.close();
});

test('direction steers a music video: sent as options.direction, music_space only, 500 characters', async () => {
  const stub = await startStub({ estimate: 350 });
  const h = harness(stub);
  const ok = await h.call('cast_create_video', { kind: 'url', url: 'https://example.com/t.mp3', preset: 'music_space', direction: '  calm, warm, two black holes late  ', max_credits: 400 });
  assert.ok(!ok.isError, textOf(ok));
  assert.strictEqual(stub.calls.find((c) => c.url === '/api/cast/jobs').body.options.direction, 'calm, warm, two black holes late');
  assert.match(textOf(await h.call('cast_quote', { kind: 'url', url: 'https://example.com/t.mp3', preset: 'music_space', direction: 'x'.repeat(501) })), /500 characters/);
  assert.match(textOf(await h.call('cast_quote', { kind: 'transcript', transcript: 'Host: hi', direction: 'more galaxies' })), /only applies to preset music_space/);
  await stub.close();
});
