'use strict';

// Spec 5: the user's own video clips as the backdrop. Clips are generated with ffmpeg's test sources, so nothing
// here needs real footage, a real API or any credits.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const test = require('node:test');

const { createServer } = require('../src/server/index');
const { createUploadStore, UploadError, ownerHashForKey, cleanLabel } = require('../src/uploads/store');
const { sniffVideo, probeVideo } = require('../src/uploads/sniff');
const { proxyArgs } = require('../src/uploads/transcode');
const { createServer: createStdioServer } = require('../src/mcp/server');
const { buildWorkerManifest } = require('../src/worker/index');

const KEY = 'e3d_cast_pay_' + 'a'.repeat(64);
const OTHER_KEY = 'e3d_cast_pay_' + 'b'.repeat(64);
const HAVE_FFMPEG = (() => {
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    return /libx264/.test(execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }));
  } catch (_e) { return false; }
})();
const skip = !HAVE_FFMPEG && 'ffmpeg with libx264 and ffprobe not installed';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-footage-'));
function ff(args) { execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'ignore' }); }
// opts: { w, h, seconds, audio, ext }
function makeClip(name, { w = 320, h = 240, seconds = 2, audio = false, ext = 'mp4' } = {}) {
  const out = path.join(work, `${name}.${ext}`);
  const args = ['-f', 'lavfi', '-i', `testsrc=size=${w}x${h}:rate=30:duration=${seconds}`];
  if (audio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`);
  if (ext === 'webm') args.push('-c:v', 'libvpx', '-b:v', '200k', ...(audio ? ['-c:a', 'libvorbis'] : []));
  else args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...(audio ? ['-c:a', 'aac'] : []));
  args.push('-shortest', out);
  ff(args);
  return out;
}
const read = (file) => fs.readFileSync(file);
const streamOf = (file) => fs.createReadStream(file);
const ffprobeJson = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { encoding: 'utf8' }));

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('sniffVideo reads the container from the first bytes and rejects everything else', () => {
  const pad = (b) => Buffer.concat([Buffer.from(b), Buffer.alloc(64)]);
  const ftyp = (brand) => pad(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp' + brand)]));
  assert.strictEqual(sniffVideo(ftyp('isom')).ext, '.mp4');
  assert.strictEqual(sniffVideo(ftyp('mp42')).ext, '.mp4');
  assert.strictEqual(sniffVideo(ftyp('hvc1')).ext, '.mp4');
  assert.strictEqual(sniffVideo(ftyp('qt  ')).ext, '.mov');
  assert.strictEqual(sniffVideo(pad(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f]), Buffer.from('B\x82\x84webm')]))).ext, '.webm');
  assert.strictEqual(sniffVideo(ftyp('M4A ')), null, 'audio-only brand');
  assert.strictEqual(sniffVideo(pad(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88]) )), null, 'matroska without webm doctype');
  assert.strictEqual(sniffVideo(pad('RIFF\x00\x00\x00\x00WAVE')), null, 'a wav renamed .mp4');
  assert.strictEqual(sniffVideo(Buffer.from('<?php echo 1; ?>')), null);
  assert.strictEqual(sniffVideo(Buffer.from('ftyp')), null, 'too short');
});

test('the label is plain text of at most 60 characters', () => {
  assert.strictEqual(cleanLabel('  muscle\u0000-up\n\t'), 'muscle -up');
  assert.strictEqual(cleanLabel('x'.repeat(100)).length, 60);
  assert.strictEqual(cleanLabel(undefined), '');
  assert.strictEqual(cleanLabel(null), '');
});

test('the proxy ffmpeg command is fixed: no network, only two paths and a table size', () => {
  const args = proxyArgs({ input: '/up/cast_upload_aaaaaaaaaaaaaaaa.src.mp4', output: '/up/cast_upload_aaaaaaaaaaaaaaaa.mp4', orientation: 'portrait', maxSeconds: 60 });
  assert.strictEqual(args[args.indexOf('-protocol_whitelist') + 1], 'file');
  assert.ok(args.indexOf('-protocol_whitelist') < args.indexOf('-i'), 'whitelist is an input option');
  assert.ok(args.includes('-an') && args.includes('-sn') && args.includes('-dn'));
  assert.ok(args.some((a) => /^scale=1080:1920:/.test(a)));
  assert.ok(proxyArgs({ input: 'a', output: 'b', orientation: 'landscape', maxSeconds: 60 }).some((a) => /^scale=1920:1080:/.test(a)));
  // a hostile orientation falls back to portrait
  assert.ok(proxyArgs({ input: 'a', output: 'b', orientation: '1;rm -rf /', maxSeconds: 60 }).some((a) => /^scale=1080:1920:/.test(a)));
  assert.deepStrictEqual(args.filter((a) => a.includes('/up/')), ['/up/cast_upload_aaaaaaaaaaaaaaaa.src.mp4', '/up/cast_upload_aaaaaaaaaaaaaaaa.mp4']);
});

test('probeVideo accepts phone-style clips and refuses unusable ones', { skip }, async () => {
  const good = await probeVideo(makeClip('good', { audio: true }));
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.hasAudio, true);
  assert.strictEqual(good.width, 320);
  assert.ok(good.durationSeconds > 1.5 && good.durationSeconds < 2.5);
  assert.strictEqual((await probeVideo(makeClip('silent'))).hasAudio, false);

  const tooLong = await probeVideo(makeClip('long', { seconds: 3 }), { maxSeconds: 1 });
  assert.strictEqual(tooLong.ok, false);
  assert.match(tooLong.reason, /seconds long/);

  const twoVideo = path.join(work, 'two.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=30:duration=1', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30:duration=1', '-map', '0:v', '-map', '1:v', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', twoVideo]);
  assert.match((await probeVideo(twoVideo)).reason, /more than one video/);

  const audioOnly = path.join(work, 'audio-only.mp4');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', audioOnly]);
  assert.match((await probeVideo(audioOnly)).reason, /no video track/);

  const garbage = path.join(work, 'garbage.mp4');
  fs.writeFileSync(garbage, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(200, 7)]));
  assert.strictEqual((await probeVideo(garbage)).ok, false);

  const tiny = await probeVideo(makeClip('tiny', { w: 32, h: 32 }));
  assert.strictEqual(tiny.ok, false);
});

function newStore(extra = {}) {
  const dir = fs.mkdtempSync(path.join(work, 'store-'));
  return { dir, store: createUploadStore({ dir, ...extra }) };
}
const owner = ownerHashForKey(KEY);

test('store: a clip becomes a proxy with its own upload id, label and record; the original is gone', { skip }, async () => {
  const { dir, store } = newStore();
  try {
    const link = store.request({ ownerHash: owner, purpose: 'footage' });
    assert.strictEqual(link.kind, 'footage');
    assert.strictEqual(link.orientation, 'portrait');
    assert.strictEqual(link.maxFiles, 10);
    const clip = makeClip('squat', { w: 400, h: 300, seconds: 2, audio: true });
    const got = await store.receive(link.token, streamOf(clip), { 'content-length': String(fs.statSync(clip).size) }, { label: '  Muscle\u0000-up ' });
    assert.match(got.uploadId, /^cast_upload_[0-9a-f]{16}$/);
    assert.strictEqual(got.label, 'Muscle -up');
    assert.strictEqual(got.clipCount, 1);
    assert.strictEqual(got.remainingFiles, 9);
    assert.strictEqual(got.width, 1080);
    assert.strictEqual(got.height, 1920);

    const record = JSON.parse(fs.readFileSync(path.join(dir, `${got.uploadId}.json`), 'utf8'));
    assert.strictEqual(record.kind, 'footage');
    assert.strictEqual(record.label, 'Muscle -up');
    assert.strictEqual(record.ownerHash, owner);
    assert.ok(path.isAbsolute(record.path) && record.path.endsWith('.mp4'));
    assert.ok(record.durationSeconds > 1.5 && record.durationSeconds <= 60);
    assert.deepStrictEqual([record.width, record.height], [1080, 1920]);
    assert.ok(record.bytes > 0 && record.sizeBytes === record.bytes);

    const files = fs.readdirSync(dir);
    assert.ok(!files.some((f) => /\.src\.|\.part$/.test(f)), `original and partial files are removed: ${files}`);
    const info = ffprobeJson(record.path);
    const v = info.streams.filter((s) => s.codec_type === 'video');
    assert.strictEqual(v.length, 1);
    assert.strictEqual(info.streams.filter((s) => s.codec_type === 'audio').length, 0, 'clip audio is stripped');
    assert.strictEqual(v[0].codec_name, 'h264');
    assert.strictEqual(v[0].width, 1080);
    assert.strictEqual(v[0].height, 1920);
    assert.strictEqual(Math.round(Number(v[0].avg_frame_rate.split('/')[0]) / Number(v[0].avg_frame_rate.split('/')[1])), 30);

    // what the page and the owner may know
    const page = store.describeToken(link.token);
    assert.strictEqual(page.kind, 'footage');
    assert.strictEqual(page.remainingFiles, 9);
    assert.deepStrictEqual(page.clips.map((c) => c.label), ['Muscle -up']);
    assert.ok(!JSON.stringify(page).includes(owner), 'the page never sees the owner');
    const mine = store.describeForOwner(link.uploadId, owner);
    assert.strictEqual(mine.kind, 'footage');
    assert.strictEqual(mine.clips[0].uploadId, got.uploadId);
    assert.strictEqual(store.describeForOwner(link.uploadId, ownerHashForKey(OTHER_KEY)), null);

    // ownership: another key cannot use the clip, and a clip is not audio
    assert.strictEqual(store.resolveReady(got.uploadId, owner, { footage: true }).label, 'Muscle -up');
    assert.throws(() => store.resolveReady(got.uploadId, ownerHashForKey(OTHER_KEY), { footage: true }), (e) => e instanceof UploadError && e.code === 'UPLOAD_NOT_OWNED');
    assert.throws(() => store.resolveReady(got.uploadId, owner), (e) => e.code === 'IS_A_CLIP');
    assert.throws(() => store.resolveReady(link.uploadId, owner, { footage: true }), (e) => e.code === 'UPLOAD_IS_LINK');
  } finally { store.stop(); }
});

test('store: file, count and total limits, bad files, and the link stays open after a rejection', { skip }, async () => {
  const small = makeClip('s1', { w: 160, h: 120, seconds: 1 });
  const size = fs.statSync(small).size;
  const { store } = newStore({ footageMaxFiles: 2, footageMaxBytes: size * 3, footageTotalBytes: Math.round(size * 2.5) });
  try {
    const link = store.request({ ownerHash: owner, purpose: 'footage', orientation: 'landscape' });
    assert.strictEqual(link.orientation, 'landscape');
    const code = async (promise) => { try { await promise; return 'ok'; } catch (e) { return e.code; } };

    // not a video: refused, link still open
    assert.strictEqual(await code(store.receive(link.token, fs.createReadStream(path.join(work, 'garbage.mp4')), {}, {})), 'UNREADABLE');
    assert.strictEqual(await code(store.receive(link.token, require('stream').Readable.from([Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt  not video at all, just a renamed wav file')]), {}, {})), 'UNSUPPORTED_TYPE');
    assert.strictEqual(store.describeToken(link.token).state, 'pending');
    assert.strictEqual(store.describeToken(link.token).remainingFiles, 2);

    // too large for one file (declared length)
    assert.strictEqual(await code(store.receive(link.token, streamOf(small), { 'content-length': String(size * 4) }, {})), 'TOO_LARGE');

    const a = await store.receive(link.token, streamOf(small), {}, { label: 'a' });
    assert.strictEqual(a.width, 1920);
    // total limit: 2.5 sizes allowed, the second clip fits, a third would not
    const b = await store.receive(link.token, streamOf(small), {}, { label: 'b' });
    assert.strictEqual(b.remainingFiles, 0);
    assert.strictEqual(await code(store.receive(link.token, streamOf(small), {}, {})), 'TOO_MANY_FILES');
    assert.strictEqual(store.describeToken(link.token).state, 'full');
  } finally { store.stop(); }

  const { store: s2 } = newStore({ footageTotalBytes: Math.round(size * 1.5) });
  try {
    const l2 = s2.request({ ownerHash: owner, purpose: 'footage' });
    await s2.receive(l2.token, streamOf(small), {}, { label: 'one' });
    let err;
    try { await s2.receive(l2.token, streamOf(small), {}, { label: 'two' }); } catch (e) { err = e; }
    assert.ok(err && /TOO_LARGE|TOTAL_TOO_LARGE/.test(err.code), `second clip over the total: ${err && err.code}`);
  } finally { s2.stop(); }
});

test('store: a clip over the length limit is refused with the reason, and retention removes the files', { skip }, async () => {
  let t = Date.now();
  const { dir, store } = newStore({ footageMaxSeconds: 1, now: () => t });
  try {
    const link = store.request({ ownerHash: owner, purpose: 'footage' });
    let err;
    try { await store.receive(link.token, streamOf(makeClip('three-sec', { seconds: 3 })), {}, {}); } catch (e) { err = e; }
    assert.ok(err && err.code === 'UNREADABLE' && /seconds long/.test(err.message), err && err.message);
    const ok = await store.receive(link.token, streamOf(makeClip('half', { seconds: 1 })), {}, { label: 'x' });
    const record = JSON.parse(fs.readFileSync(path.join(dir, `${ok.uploadId}.json`), 'utf8'));
    assert.ok(fs.existsSync(record.path));
    t += 25 * 60 * 60 * 1000;
    store.sweep();
    assert.ok(!fs.existsSync(record.path), 'proxy deleted after 24 h');
    assert.ok(!fs.existsSync(path.join(dir, `${ok.uploadId}.json`)), 'record deleted after 24 h');
    assert.throws(() => store.resolveReady(ok.uploadId, owner, { footage: true }), (e) => /UPLOAD_GONE|UPLOAD_NOT_READY/.test(e.code));
  } finally { store.stop(); }
});

// ---- the whole server: web UI link, upload, ownership guard, MCP ----------------------------------------------

async function startApi() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : undefined;
      calls.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
      const send = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
      if (req.url.startsWith('/api/payments/credits/balance')) {
        const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
        return key === KEY || key === OTHER_KEY ? send(200, { credits: 1000 }) : send(401, { error: 'bad key' });
      }
      const clips = parsed && parsed.options && parsed.options.clips;
      const fee = clips ? { clipCount: clips.length, clipFeeCredits: 5 * clips.length, clipFeeCreditsPerClip: 5 } : {};
      if (req.url.endsWith('/quote')) return send(200, { estimatedCredits: 120 + (clips ? 5 * clips.length : 0), ...fee });
      if (req.url === '/api/cast/jobs' || req.url === '/api/cast/prompt-to-podcast') return send(200, { jobId: 'cast_job_abc12345', status: 'queued', spentCredits: 125, balance: { credits: 875 } });
      if (req.url.startsWith('/api/cast/capabilities')) return send(200, { inputs: ['upload', 'url', 'transcript'], presets: ['short'], backdrops: ['auto', 'stock', 'nasa', 'clips'], tiers: [], clips: { maxClips: 10, maxLabelChars: 60, feeCreditsPerClip: 5, freeWelcomeTier: false } });
      return send(404, { error: 'not found' });
    });
  });
  const url = await listen(server);
  return { url, calls, close: () => new Promise((r) => server.close(r)) };
}

async function startCast() {
  const api = await startApi();
  const dir = fs.mkdtempSync(path.join(work, 'cast-'));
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
  return {
    url, dir, api, rpc, tool,
    putClip: (token, file, label) => fetch(`${url}/ui-api/uploads/${token}${label === undefined ? '' : `?label=${encodeURIComponent(label)}`}`, { method: 'PUT', body: read(file), headers: { 'content-type': 'application/octet-stream' } }),
    link: (key, body) => fetch(`${url}/ui-api/footage/link`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body || {}) }),
    post: (p, key, body) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) }),
    async close() { await new Promise((r) => server.close(r)); await api.close(); },
  };
}

test('web UI: footage link needs a real key; clips upload with labels; jobs naming clips are checked for ownership', { skip }, async () => {
  const cast = await startCast();
  try {
    assert.strictEqual((await cast.link(null)).status, 401, 'no key');
    assert.strictEqual((await cast.link('not-a-key')).status, 401, 'malformed key');
    assert.strictEqual((await cast.link('e3d_cast_pay_' + 'c'.repeat(64))).status, 401, 'key the API does not accept');

    const made = await cast.link(KEY, { orientation: 'portrait' });
    assert.strictEqual(made.status, 201);
    const link = await made.json();
    assert.match(link.token, /^[A-Za-z0-9_-]{43}$/);
    assert.strictEqual(link.maxFiles, 10);
    assert.strictEqual(link.totalBytes, 400 * 1024 * 1024);

    const page = await (await fetch(`${cast.url}/ui-api/uploads/${link.token}`)).json();
    assert.strictEqual(page.kind, 'footage');
    assert.strictEqual(page.maxSeconds, 60);

    const put = await cast.putClip(link.token, makeClip('web1', { seconds: 1 }), 'handstand');
    assert.strictEqual(put.status, 201);
    const clip = await put.json();
    assert.strictEqual(clip.label, 'handstand');
    assert.strictEqual(clip.clipCount, 1);
    const notVideo = await cast.putClip(link.token, path.join(work, 'garbage.mp4'), 'junk');
    assert.strictEqual(notVideo.status, 422);

    // the owner's job goes through with the clips and the saved label filled in
    const before = cast.api.calls.length;
    const own = await cast.post('/api/cast/jobs', KEY, { input: { kind: 'transcript', text: 'x' }, preset: 'short', options: { backdrop: 'clips', clips: [{ uploadId: clip.uploadId, label: '' }] } });
    assert.strictEqual(own.status, 200);
    const sent = cast.api.calls.slice(before).find((c) => c.url === '/api/cast/jobs');
    assert.deepStrictEqual(sent.body.options.clips, [{ uploadId: clip.uploadId, label: 'handstand' }]);
    assert.strictEqual(sent.headers['content-length'], String(Buffer.byteLength(JSON.stringify(sent.body))), 'rewritten body has its own length');

    // another key cannot use it, and the request never reaches the API
    const calls = cast.api.calls.length;
    const stolen = await cast.post('/api/cast/jobs', OTHER_KEY, { input: { kind: 'transcript', text: 'x' }, preset: 'short', options: { backdrop: 'clips', clips: [{ uploadId: clip.uploadId, label: 'mine now' }] } });
    assert.strictEqual(stolen.status, 403);
    assert.strictEqual((await stolen.json()).code, 'UPLOAD_NOT_OWNED');
    assert.strictEqual(cast.api.calls.length, calls, 'nothing was forwarded');
    // the prompt route and the quotes are guarded the same way
    for (const p of ['/api/cast/prompt-to-podcast', '/api/cast/jobs/quote', '/api/cast/prompt-to-podcast/quote']) {
      const res = await cast.post(p, OTHER_KEY, { topic: 'x', preset: 'short', options: { backdrop: 'clips', clips: [{ uploadId: clip.uploadId }] } });
      assert.strictEqual(res.status, 403, p);
    }
    assert.strictEqual((await cast.post('/api/cast/jobs', null, { options: { backdrop: 'clips', clips: [{ uploadId: clip.uploadId }] } })).status, 401, 'no key');
    assert.strictEqual((await cast.post('/api/cast/jobs', KEY, { options: { backdrop: 'clips', clips: [{ uploadId: 'cast_upload_ffffffffffffffff' }] } })).status, 403, 'unknown id looks like not yours');
    assert.strictEqual((await cast.post('/api/cast/jobs', KEY, { options: { backdrop: 'clips', clips: [] } })).status, 400);
    assert.strictEqual(cast.api.calls.length, calls, 'still nothing forwarded');

    // a job without clips passes through untouched
    const plain = await cast.post('/api/cast/jobs', KEY, { input: { kind: 'transcript', text: 'plain' }, preset: 'short', options: { backdrop: 'auto' } });
    assert.strictEqual(plain.status, 200);
    assert.strictEqual(cast.api.calls[cast.api.calls.length - 1].body.input.text, 'plain');
  } finally { await cast.close(); }
});

test('hosted MCP: footage link, clip listing, quote with the clip fee, and the ownership check before any spend', { skip }, async () => {
  const cast = await startCast();
  try {
    const listed = await cast.rpc(KEY, 'tools/list', {});
    const req = listed.tools.find((t) => t.name === 'cast_request_upload');
    assert.ok(req.inputSchema.properties.purpose.enum.includes('footage'));
    const mk = listed.tools.find((t) => t.name === 'cast_make_video');
    assert.ok(mk.inputSchema.properties.backdrop.enum.includes('clips'));
    assert.ok(mk.inputSchema.properties.clips);
    for (const t of listed.tools) {
      assert.ok(!/\b(call|use) cast_/i.test(t.description), `${t.name}: no instructions about other tools`);
    }

    const requested = await cast.tool(KEY, 'cast_request_upload', { purpose: 'footage', orientation: 'portrait' });
    assert.ok(!requested.isError, JSON.stringify(requested));
    const d = requested.structuredContent;
    assert.strictEqual(d.kind, 'footage');
    assert.strictEqual(d.max_files, 10);
    const token = new URL(d.upload_url).pathname.split('/').pop();
    const clipA = await (await cast.putClip(token, makeClip('m1', { seconds: 1 }), 'muscle-up')).json();
    const clipB = await (await cast.putClip(token, makeClip('m2', { seconds: 1 }), 'sled push')).json();

    const status = await cast.tool(KEY, 'cast_get_upload', { upload_id: d.upload_id });
    assert.strictEqual(status.structuredContent.status, 'ready');
    assert.deepStrictEqual(status.structuredContent.clips.map((c) => c.label), ['muscle-up', 'sled push']);
    assert.strictEqual(status.structuredContent.clips[0].upload_id, clipA.uploadId);
    assert.strictEqual((await cast.tool(OTHER_KEY, 'cast_get_upload', { upload_id: d.upload_id })).isError, true, 'another key cannot list them');

    const args = { kind: 'prompt', topic: 'my routine', preset: 'short', backdrop: 'clips', clips: [{ upload_id: clipA.uploadId, label: 'muscle-up' }, { upload_id: clipB.uploadId }] };
    const quote = await cast.tool(KEY, 'cast_quote', args);
    assert.ok(!quote.isError, JSON.stringify(quote));
    const sentQuote = cast.api.calls.filter((c) => c.url.endsWith('/quote')).pop();
    assert.deepStrictEqual(sentQuote.body.options.clips, [{ uploadId: clipA.uploadId, label: 'muscle-up' }, { uploadId: clipB.uploadId, label: 'sled push' }]);
    assert.strictEqual(sentQuote.body.options.backdrop, 'clips');
    assert.match(quote.content[0].text, /includes 10 credits for 2 clips \(5 each\)/);
    assert.strictEqual(quote.structuredContent.clip_fee_credits, 10);

    // another key naming those clips is refused before anything is quoted or spent
    const calls = cast.api.calls.length;
    const refused = await cast.tool(OTHER_KEY, 'cast_make_video', args);
    assert.strictEqual(refused.isError, true);
    assert.match(refused.content[0].text, /does not exist for this Cast account/);
    assert.strictEqual(cast.api.calls.length, calls, 'no API call at all');

    // the real thing: the job carries the clips
    const made = await cast.tool(KEY, 'cast_create_video', { ...args, max_credits: 200 });
    assert.ok(!made.isError, JSON.stringify(made));
    const sentJob = cast.api.calls.filter((c) => c.url === '/api/cast/prompt-to-podcast').pop();
    assert.strictEqual(sentJob.body.options.clips.length, 2);

    // bad arguments
    for (const bad of [
      { ...args, clips: [] },
      { ...args, clips: [{ upload_id: 'nope' }] },
      { ...args, clips: undefined },
      { kind: 'prompt', topic: 'x', clips: [{ upload_id: clipA.uploadId }] },
      { ...args, clips: [{ upload_id: clipA.uploadId, label: 'y'.repeat(61) }] },
      { ...args, preset: 'music_space' },
    ]) {
      assert.strictEqual((await cast.tool(KEY, 'cast_quote', bad)).isError, true, JSON.stringify(bad).slice(0, 80));
    }
    // a clip is not an audio upload, and an audio upload is not a clip
    const audioUse = await cast.tool(KEY, 'cast_quote', { kind: 'upload', upload_id: clipA.uploadId });
    assert.strictEqual(audioUse.isError, true);

    const caps = await cast.tool(KEY, 'cast_capabilities', {});
    assert.strictEqual(caps.structuredContent.clips.fee_credits_per_clip, 5);
    assert.ok(caps.structuredContent.backdrops.includes('clips'));
  } finally { await cast.close(); }

  // the local stdio server has no upload links, so it cannot use clips
  const out = [];
  const local = createStdioServer({ env: {}, write: (m) => out.push(m), key: KEY });
  await local.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cast_quote', arguments: { kind: 'prompt', topic: 'x', backdrop: 'clips', clips: [{ upload_id: 'cast_upload_0123456789abcdef' }] } } });
  assert.match(out[0].result.content[0].text, /hosted Cast connector only/);
});

test('worker: clips become the pod2vid manifest field, from the saved records, with strict path checks', { skip }, async () => {
  const { dir, store } = newStore();
  try {
    const link = store.request({ ownerHash: owner, purpose: 'footage' });
    const a = await store.receive(link.token, streamOf(makeClip('w1', { seconds: 1 })), {}, { label: 'Burpees' });
    const b = await store.receive(link.token, streamOf(makeClip('w2', { seconds: 1 })), {}, { label: 'Assault bike' });
    const config = { storageDir: dir, uploadDir: dir, manifestDir: path.join(dir, 'manifests') };
    const job = (clips, backdrop = 'clips') => ({ jobId: 'cast_job_abcd1234', tier: 'starter', outputPreset: 'short', inputKind: 'transcript', options: { backdrop, clips, transcriptText: 'hello' } });

    const manifest = await buildWorkerManifest(job([{ uploadId: a.uploadId, label: '' }, { uploadId: b.uploadId, label: ' Bike\u0000 day ' }]), config);
    assert.strictEqual(manifest.options.backdrop, 'clips');
    assert.strictEqual(manifest.options.clips.length, 2);
    assert.deepStrictEqual(manifest.options.clips.map((c) => c.label), ['Burpees', 'Bike day'], 'empty label falls back to the saved one');
    for (const c of manifest.options.clips) {
      assert.ok(path.isAbsolute(c.path) && c.path.endsWith('.mp4') && c.path.startsWith(fs.realpathSync(dir) + path.sep));
      assert.ok(c.durationSeconds > 0 && c.durationSeconds <= 60);
    }
    // no clips field unless the backdrop is clips
    const plain = await buildWorkerManifest(job(undefined, 'auto'), config);
    assert.strictEqual(plain.options.clips, undefined);

    await assert.rejects(() => buildWorkerManifest(job([]), config), /between 1 and 10 clips/);
    await assert.rejects(() => buildWorkerManifest(job([{ uploadId: 'cast_upload_0000000000000000' }]), config), /kept for 24 hours/);
    await assert.rejects(() => buildWorkerManifest(job([{ uploadId: '../../etc/passwd' }]), config), /no valid upload id/);
    fs.rmSync(JSON.parse(fs.readFileSync(path.join(dir, `${a.uploadId}.json`), 'utf8')).path);
    await assert.rejects(() => buildWorkerManifest(job([{ uploadId: a.uploadId }]), config), /kept for 24 hours/);

    // a record that points outside the uploads directory is refused
    const outside = path.join(work, 'outside.mp4');
    fs.copyFileSync(makeClip('w3', { seconds: 1 }), outside);
    fs.writeFileSync(path.join(dir, 'cast_upload_1111111111111111.json'), JSON.stringify({ kind: 'footage', path: outside, label: 'x', durationSeconds: 1 }));
    await assert.rejects(() => buildWorkerManifest(job([{ uploadId: 'cast_upload_1111111111111111' }]), config), /not a valid clip file/);
    // and one with an impossible length
    fs.writeFileSync(path.join(dir, 'cast_upload_2222222222222222.json'), JSON.stringify({ kind: 'footage', path: JSON.parse(fs.readFileSync(path.join(dir, `${b.uploadId}.json`), 'utf8')).path, label: 'x', durationSeconds: 61 }));
    await assert.rejects(() => buildWorkerManifest(job([{ uploadId: 'cast_upload_2222222222222222' }]), config), /unusable length/);
  } finally { store.stop(); }
});

test('the upload page switches to a multi-clip view for footage links, using textContent for user text', () => {
  const js = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'ui', 'upload.js'), 'utf8');
  assert.match(js, /info\.kind === 'footage'/);
  assert.match(js, /\?label=' \+ encodeURIComponent/);
  assert.ok(!/innerHTML/.test(js), 'the page never builds markup from user text');
  const app = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'ui', 'app.js'), 'utf8');
  const section = app.slice(app.indexOf('function renderClipsSection'), app.indexOf('function renderPresetGrid'));
  assert.ok(!/innerHTML\s*=\s*`[^`]*\$\{(clip|item)\b/.test(section), 'file names and labels are never put into markup');
  assert.match(app, /canUseClips\(\)/);
  assert.match(fs.readFileSync(path.resolve(__dirname, '..', 'src', 'ui', 'welcome.js'), 'utf8'), /welcomeKey/);
});
