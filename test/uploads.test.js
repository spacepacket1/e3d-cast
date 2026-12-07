'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const test = require('node:test');

const { createServer } = require('../src/server/index');
const { createUploadStore, UploadError, sha256 } = require('../src/uploads/store');
const { sniffAudio } = require('../src/uploads/sniff');
const { createServer: createStdioServer } = require('../src/mcp/server');

const KEY = 'e3d_cast_pay_' + 'a'.repeat(64);
const OTHER_KEY = 'e3d_cast_pay_' + 'b'.repeat(64);
const HAVE_FFPROBE = (() => { try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch (_e) { return false; } })();

// A real, tiny PCM WAV (0.5 s of silence, 8 kHz mono 16-bit).
function wav(seconds = 0.5) {
  const samples = Math.round(8000 * seconds);
  const data = Buffer.alloc(samples * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24); head.writeUInt32LE(16000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApi() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined });
      const send = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
      if (req.url.startsWith('/api/payments/credits/balance')) return send(200, { credits: 1000 });
      if (req.url.endsWith('/quote')) return send(200, { estimatedCredits: 350 });
      if (req.url === '/api/cast/jobs') return send(200, { jobId: 'cast_job_abc12345', status: 'queued', spentCredits: 350, balance: { credits: 650 } });
      return send(404, { error: 'not found' });
    });
  });
  const url = await listen(server);
  return { url, calls, close: () => new Promise((r) => server.close(r)) };
}

async function startCast({ maxMb } = {}) {
  const api = await startApi();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-upload-test-'));
  const saved = process.env.CAST_HOSTED_UPLOAD_MAX_MB;
  if (maxMb) process.env.CAST_HOSTED_UPLOAD_MAX_MB = String(maxMb);
  const server = createServer({
    spacepacketApiUrl: api.url,
    oauthDir: path.join(dir, 'oauth'),
    publicBaseUrl: 'https://cast.test',
    uploadDir: path.join(dir, 'uploads'),
    publicSamplesDir: path.join(dir, 'samples'),
    uiDir: path.resolve(__dirname, '..', 'src', 'ui'),
  });
  const url = await listen(server);
  const rpc = async (token, method, params) => (await (await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })).json()).result;
  const tool = (token, name, args) => rpc(token, 'tools/call', { name, arguments: args });
  const tokenOf = (result) => new URL(result.structuredContent.upload_url).pathname.split('/').pop();
  return {
    url, dir, api, rpc, tool, tokenOf,
    put: (token, body, headers = {}) => fetch(`${url}/ui-api/uploads/${token}`, { method: 'PUT', body, headers }),
    async close() {
      await new Promise((r) => server.close(r));
      await api.close();
      if (saved === undefined) delete process.env.CAST_HOSTED_UPLOAD_MAX_MB; else process.env.CAST_HOSTED_UPLOAD_MAX_MB = saved;
    },
  };
}

test('sniffAudio detects types from bytes and rejects text', () => {
  const pad = (b) => Buffer.concat([Buffer.from(b), Buffer.alloc(32)]);
  assert.strictEqual(sniffAudio(pad('ID3\x04')).ext, '.mp3');
  assert.strictEqual(sniffAudio(pad([0xff, 0xfb, 0x90, 0x00])).ext, '.mp3');
  assert.strictEqual(sniffAudio(pad([0xff, 0xf1, 0x50, 0x80])).ext, '.aac');
  assert.strictEqual(sniffAudio(pad(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypM4A ')]))).ext, '.m4a');
  assert.strictEqual(sniffAudio(pad(Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom')]))).ext, '.mp4');
  assert.strictEqual(sniffAudio(wav()).ext, '.wav');
  assert.strictEqual(sniffAudio(pad('OggS')).ext, '.ogg');
  assert.strictEqual(sniffAudio(pad('fLaC')).ext, '.flac');
  assert.strictEqual(sniffAudio(Buffer.from('<?php echo 1; ?> not audio at all')), null);
  assert.strictEqual(sniffAudio(Buffer.from('MZ\x90\x00 an executable')), null);
});

test('hosted server lists the upload tools; the local stdio server does not', async () => {
  const cast = await startCast();
  try {
    const listed = await cast.rpc(KEY, 'tools/list', {});
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.includes('cast_request_upload') && names.includes('cast_get_upload'));
    const request = listed.tools.find((t) => t.name === 'cast_request_upload');
    assert.strictEqual(request.annotations.readOnlyHint, false);
    assert.strictEqual(request.annotations.destructiveHint, false);
    assert.strictEqual(listed.tools.find((t) => t.name === 'cast_get_upload').annotations.readOnlyHint, true);
  } finally { await cast.close(); }

  const out = [];
  const local = createStdioServer({ env: {}, write: (m) => out.push(m), key: KEY });
  await local.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(!out[0].result.tools.some((t) => /upload/.test(t.name)), 'stdio server must not offer hosted upload tools');
  out.length = 0;
  await local.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cast_quote', arguments: { kind: 'upload', upload_id: 'cast_upload_0123456789abcdef' } } });
  assert.match(out[0].result.content[0].text, /hosted server/);
});

test('request -> page -> upload -> quote -> create video, end to end', { skip: !HAVE_FFPROBE && 'ffprobe not installed' }, async () => {
  const cast = await startCast();
  try {
    const requested = await cast.tool(KEY, 'cast_request_upload', { filename: 'my song.mp3', size_bytes: wav().length, purpose: 'music_video' });
    assert.ok(!requested.isError, JSON.stringify(requested));
    const { upload_url: link, upload_id: uploadId, expires_in_seconds: ttl, max_bytes: maxBytes } = requested.structuredContent;
    assert.match(link, /^https:\/\/cast\.test\/u\/[A-Za-z0-9_-]{43}$/);
    assert.match(uploadId, /^cast_upload_[0-9a-f]{16}$/);
    assert.strictEqual(ttl, 1800);
    assert.strictEqual(maxBytes, 80 * 1024 * 1024);
    const token = cast.tokenOf(requested);

    // the page and the status call
    const page = await fetch(`${cast.url}/u/${token}`);
    assert.strictEqual(page.status, 200);
    assert.strictEqual(page.headers.get('cache-control'), 'no-store');
    assert.strictEqual(page.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(page.headers.get('x-frame-options'), 'DENY');
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const html = await page.text();
    assert.ok(!/googletagmanager|google-analytics|fonts\.googleapis/.test(html), 'no third-party scripts on a page whose URL holds a token');
    const info = await (await fetch(`${cast.url}/ui-api/uploads/${token}`)).json();
    assert.strictEqual(info.state, 'pending');
    assert.strictEqual(info.fileName, 'my song.mp3');
    assert.ok(!('ownerHash' in info) && !JSON.stringify(info).includes(sha256(KEY)));

    // not ready yet: using it spends nothing
    const early = await cast.tool(KEY, 'cast_create_video', { kind: 'upload', upload_id: uploadId, preset: 'music_space', max_credits: 400 });
    assert.ok(early.isError);
    assert.match(early.content[0].text, /not been uploaded yet/);
    assert.ok(!cast.api.calls.some((c) => c.url === '/api/cast/jobs'));
    const pending = await cast.tool(KEY, 'cast_get_upload', { upload_id: uploadId });
    assert.strictEqual(pending.structuredContent.status, 'pending');

    // upload (the file name and type the client claims do not matter)
    const put = await cast.put(token, wav(), { 'content-type': 'application/x-evil' });
    assert.strictEqual(put.status, 201, await put.clone().text());
    assert.strictEqual(put.headers.get('cache-control'), 'no-store');
    const done = await put.json();
    assert.strictEqual(done.uploadId, uploadId);

    const ready = await cast.tool(KEY, 'cast_get_upload', { upload_id: uploadId });
    assert.strictEqual(ready.structuredContent.status, 'ready');
    assert.ok(ready.structuredContent.duration_seconds > 0);
    assert.strictEqual(ready.structuredContent.content_type, 'audio/wav');

    // the manifest has the shape the worker reads, and the stored name is server-generated
    const manifest = JSON.parse(fs.readFileSync(path.join(cast.dir, 'uploads', `${uploadId}.json`), 'utf8'));
    assert.strictEqual(manifest.uploadId, uploadId);
    assert.strictEqual(manifest.path, path.join(cast.dir, 'uploads', `${uploadId}.wav`));
    assert.strictEqual(manifest.sizeBytes, wav().length);
    assert.ok(fs.existsSync(manifest.path));
    assert.ok(!fs.existsSync(path.join(cast.dir, 'uploads', `${uploadId}.part`)));

    // the quote and the job use the real upload
    const quote = await cast.tool(KEY, 'cast_quote', { kind: 'upload', upload_id: uploadId, preset: 'music_space' });
    assert.ok(!quote.isError, JSON.stringify(quote));
    const quoteCall = cast.api.calls.filter((c) => c.url === '/api/cast/jobs/quote').pop();
    assert.deepStrictEqual(quoteCall.body.input, { kind: 'upload', uploadId, sizeBytes: wav().length });
    const created = await cast.tool(KEY, 'cast_create_video', { kind: 'upload', upload_id: uploadId, preset: 'music_space', max_credits: 400, direction: 'calm' });
    assert.ok(!created.isError, JSON.stringify(created));
    const submit = cast.api.calls.find((c) => c.url === '/api/cast/jobs');
    assert.deepStrictEqual(submit.body.input, { kind: 'upload', uploadId, sizeBytes: wav().length });
    assert.strictEqual(submit.body.preset, 'music_space');
    assert.strictEqual(submit.body.options.transcriptionEngine, 'assemblyai');

    // the one-call tool accepts the same upload and sends the same job (music_space default limit is 400, quote is within it)
    const made = await cast.tool(KEY, 'cast_make_video', { kind: 'upload', upload_id: uploadId, preset: 'music_space', wait_seconds: 1 });
    assert.ok(!made.isError, JSON.stringify(made));
    const submits = cast.api.calls.filter((c) => c.url === '/api/cast/jobs' && c.method === 'POST');
    assert.deepStrictEqual(submits[submits.length - 1].body.input, { kind: 'upload', uploadId, sizeBytes: wav().length });
    assert.ok(made.structuredContent.job_id, 'job id is always returned after a spend');

    // single use: a second upload to the same link is refused
    const again = await cast.put(token, wav());
    assert.strictEqual(again.status, 409);
    const infoAfter = await (await fetch(`${cast.url}/ui-api/uploads/${token}`)).json();
    assert.strictEqual(infoAfter.state, 'ready');
  } finally { await cast.close(); }
});

test('spoofed names and types are rejected, and the link stays usable', { skip: !HAVE_FFPROBE && 'ffprobe not installed' }, async () => {
  const cast = await startCast();
  try {
    const requested = await cast.tool(KEY, 'cast_request_upload', { filename: 'song.mp3' });
    const token = cast.tokenOf(requested);
    const id = requested.structuredContent.upload_id;

    // text claiming to be an mp3
    const fake = await cast.put(token, Buffer.from('#!/bin/sh\necho pwned\n'.repeat(20)), { 'content-type': 'audio/mpeg' });
    assert.strictEqual(fake.status, 415);
    // right magic bytes, but not decodable audio
    const broken = await cast.put(token, Buffer.concat([wav().subarray(0, 12), Buffer.from('garbage'.repeat(100))]));
    assert.strictEqual(broken.status, 422);
    // empty
    assert.strictEqual((await cast.put(token, Buffer.alloc(0))).status, 400);

    assert.deepStrictEqual(fs.readdirSync(path.join(cast.dir, 'uploads')).filter((f) => f.includes(id)), [], 'nothing from a rejected upload stays on disk');
    const status = await cast.tool(KEY, 'cast_get_upload', { upload_id: id });
    assert.strictEqual(status.structuredContent.status, 'rejected');
    assert.ok(status.structuredContent.reason);
    const info = await (await fetch(`${cast.url}/ui-api/uploads/${token}`)).json();
    assert.ok(info.lastError);

    const good = await cast.put(token, wav());
    assert.strictEqual(good.status, 201, 'the same link works after a rejected file');
    assert.strictEqual((await cast.tool(KEY, 'cast_get_upload', { upload_id: id })).structuredContent.status, 'ready');
  } finally { await cast.close(); }
});

test('oversize uploads are refused (declared length, streamed length, announced size)', async () => {
  const cast = await startCast({ maxMb: 1 });
  try {
    const big = Buffer.alloc(2 * 1024 * 1024, 1);
    const requested = await cast.tool(KEY, 'cast_request_upload', {});
    const token = cast.tokenOf(requested);
    assert.strictEqual(requested.structuredContent.max_bytes, 1024 * 1024);

    // Content-Length known up front
    const declared = await cast.put(token, big).catch(() => ({ status: 413 }));
    assert.strictEqual(declared.status, 413);

    // chunked, no Content-Length: stopped while streaming
    const stream = new ReadableStream({ start(c) { for (let i = 0; i < 8; i += 1) c.enqueue(big.subarray(0, 256 * 1024)); c.close(); } });
    const streamed = await fetch(`${cast.url}/ui-api/uploads/${token}`, { method: 'PUT', body: stream, duplex: 'half' }).catch(() => ({ status: 413 }));
    assert.strictEqual(streamed.status, 413);
    assert.deepStrictEqual(fs.readdirSync(path.join(cast.dir, 'uploads')).filter((f) => f.endsWith('.part')), []);

    // announced size: a file far larger than size_bytes is refused even if under the global limit
    const second = await cast.tool(KEY, 'cast_request_upload', { size_bytes: 1000 });
    const over = await cast.put(cast.tokenOf(second), Buffer.alloc(100 * 1024, 1)).catch(() => ({ status: 413 }));
    assert.strictEqual(over.status, 413);

    // asking for more than the limit up front
    const tooBig = await cast.tool(KEY, 'cast_request_upload', { size_bytes: 5 * 1024 * 1024 });
    assert.ok(tooBig.isError);
    // the link is still valid after refused uploads
    const info = await (await fetch(`${cast.url}/ui-api/uploads/${token}`)).json();
    assert.strictEqual(info.state, 'rejected');
  } finally { await cast.close(); }
});

test('an upload belongs to the key that requested it', { skip: !HAVE_FFPROBE && 'ffprobe not installed' }, async () => {
  const cast = await startCast();
  try {
    const requested = await cast.tool(KEY, 'cast_request_upload', {});
    const id = requested.structuredContent.upload_id;
    assert.strictEqual((await cast.put(cast.tokenOf(requested), wav())).status, 201);

    for (const name of ['cast_quote', 'cast_create_video']) {
      const stolen = await cast.tool(OTHER_KEY, name, { kind: 'upload', upload_id: id, preset: 'music_space', max_credits: 400 });
      assert.ok(stolen.isError, name);
      assert.match(stolen.content[0].text, /does not exist for this Cast account/);
    }
    assert.ok(!cast.api.calls.some((c) => c.url === '/api/cast/jobs'), 'nothing was submitted for the other key');
    const peek = await cast.tool(OTHER_KEY, 'cast_get_upload', { upload_id: id });
    assert.ok(peek.isError);
    // an id that never existed gets the same answer, so ids cannot be probed
    const unknown = await cast.tool(OTHER_KEY, 'cast_create_video', { kind: 'upload', upload_id: 'cast_upload_ffffffffffffffff', preset: 'music_space', max_credits: 400 });
    assert.strictEqual(unknown.content[0].text, (await cast.tool(OTHER_KEY, 'cast_create_video', { kind: 'upload', upload_id: id, preset: 'music_space', max_credits: 400 })).content[0].text);
    // a malformed id is refused before anything else
    const bad = await cast.tool(KEY, 'cast_quote', { kind: 'upload', upload_id: '../../etc/passwd' });
    assert.ok(bad.isError);
  } finally { await cast.close(); }
});

test('bad tokens are 404 and repeated guessing is rate limited', async () => {
  const cast = await startCast();
  try {
    assert.strictEqual((await fetch(`${cast.url}/ui-api/uploads/short`)).status, 404);
    assert.strictEqual((await cast.put('x'.repeat(43), wav())).status, 404);
    let limited = false;
    for (let i = 0; i < 40 && !limited; i += 1) limited = (await fetch(`${cast.url}/ui-api/uploads/${'y'.repeat(43)}`)).status === 429;
    assert.ok(limited, 'guessing tokens is eventually rate limited');
    const robots = await (await fetch(`${cast.url}/robots.txt`)).text();
    assert.match(robots, /Disallow: \/u\//);
  } finally { await cast.close(); }
});

test('store: expiry, per-key limits, retention and restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-upload-store-'));
  let clock = 1_000_000_000_000;
  const now = () => clock;
  const store = createUploadStore({ dir, now, openLimit: 3, dailyLimit: 5, probe: async () => ({ ok: true, probed: true, durationSeconds: 1 }) });
  const owner = sha256('owner-a');
  try {
    const first = store.request({ ownerHash: owner, filename: '../../evil/../name?.mp3' });
    assert.strictEqual(first.fileName, 'name_.mp3', 'file names are sanitized');
    assert.strictEqual(store.describeToken(first.token).state, 'pending');

    // expiry
    clock += 31 * 60 * 1000;
    assert.strictEqual(store.describeToken(first.token).state, 'expired');
    await assert.rejects(store.receive(first.token, require('stream').Readable.from([wav()]), {}), (e) => e instanceof UploadError && e.status === 410);
    assert.throws(() => store.resolveReady(first.uploadId, owner), (e) => e.code === 'UPLOAD_EXPIRED');

    // open-link limit (expired links do not count) and daily limit
    for (let i = 0; i < 3; i += 1) store.request({ ownerHash: owner });
    assert.throws(() => store.request({ ownerHash: owner }), (e) => e.code === 'TOO_MANY_OPEN');
    assert.strictEqual(store.request({ ownerHash: sha256('owner-b') }).uploadId.startsWith('cast_upload_'), true, 'limits are per key');
    clock += 31 * 60 * 1000;
    store.request({ ownerHash: owner }); // 5th within 24h
    assert.throws(() => store.request({ ownerHash: owner }), (e) => e.code === 'DAILY_LIMIT');

    // a finished upload is deleted after 24 hours; the record after 48
    const fresh = store.request({ ownerHash: sha256('owner-c') });
    await store.receive(fresh.token, require('stream').Readable.from([wav()]), {});
    const file = path.join(dir, `${fresh.uploadId}.wav`);
    assert.ok(fs.existsSync(file));
    assert.strictEqual(store.resolveReady(fresh.uploadId, sha256('owner-c')).sizeBytes, wav().length);

    // restart: records survive
    const reopened = createUploadStore({ dir, now, probe: async () => ({ ok: true }) });
    assert.strictEqual(reopened.describeToken(fresh.token).state, 'ready');
    reopened.stop();

    clock += 25 * 60 * 60 * 1000;
    store.sweep();
    assert.ok(!fs.existsSync(file), 'file removed after 24h');
    assert.ok(!fs.existsSync(path.join(dir, `${fresh.uploadId}.json`)));
    assert.throws(() => store.resolveReady(fresh.uploadId, sha256('owner-c')), (e) => e.status === 409 || e.status === 410);
    assert.strictEqual(store.describeForOwner(fresh.uploadId, sha256('owner-c')).state, 'gone');
    clock += 25 * 60 * 60 * 1000;
    store.sweep();
    assert.strictEqual(store.describeToken(fresh.token), null, 'record removed after 48h');
  } finally { store.stop(); }
});
