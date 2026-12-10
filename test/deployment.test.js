'use strict';

const assert = require('assert');
const path = require('path');
const test = require('node:test');
const { Readable } = require('stream');

const { createServer } = require('../src/server/index.js');

async function invoke(server, { method, url, headers, body }) {
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.method = method;
  req.url = url;
  req.headers = headers || {};

  const chunks = [];
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.finished = true;
      if (this._resolve) this._resolve();
    },
  };

  await new Promise((resolve) => {
    res._resolve = resolve;
    server.emit('request', req, res);
  });

  return {
    statusCode: res.statusCode,
    headers: res.headers,
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

test('ui config returns the configured public base URL and Get E3D link', async () => {
  process.env.CAST_PUBLIC_BASE_URL = 'https://cast.e3d.ai';
  process.env.CAST_GET_E3D_URL = 'https://e3d.ai/token';
  const server = createServer({
    rootDir: process.cwd(),
    uiDir: path.join(process.cwd(), 'src', 'ui'),
  });

  try {
    const response = await invoke(server, { method: 'GET', url: '/ui-api/config' });
    assert.strictEqual(response.statusCode, 200);
    const payload = JSON.parse(response.body);
    assert.strictEqual(payload.publicBaseUrl, 'https://cast.e3d.ai');
    assert.strictEqual(payload.getE3dUrl, 'https://e3d.ai/token');
  } finally {
    delete process.env.CAST_PUBLIC_BASE_URL;
    delete process.env.CAST_GET_E3D_URL;
  }
});

test('ui home serves the marketing page without the workspace form', async () => {
  const server = createServer({
    rootDir: process.cwd(),
    uiDir: path.join(process.cwd(), 'src', 'ui'),
  });

  const response = await invoke(server, { method: 'GET', url: '/' });
  assert.strictEqual(response.statusCode, 200);
  assert.match(response.body, /Cast \(powered by E3D\)/);
  assert.match(response.body, /id="welcome-hero"/);
  assert.ok(!/id="workspace"/.test(response.body), 'the workspace section moved to /studio');
  assert.ok(!/id="input-mode-panel"/.test(response.body));
  assert.match(response.body, /href="\/studio"/);
  // an old in-page link still lands in the studio
  assert.match(response.body, /location\.hash === "#workspace"\) location\.replace\("\/studio"\)/);
});

test('/studio serves the studio workspace (html, no-cache) and /studio/ redirects to it', async () => {
  const server = createServer({
    rootDir: process.cwd(),
    uiDir: path.join(process.cwd(), 'src', 'ui'),
  });

  const response = await invoke(server, { method: 'GET', url: '/studio' });
  assert.strictEqual(response.statusCode, 200);
  assert.match(response.headers['content-type'], /text\/html/);
  assert.strictEqual(response.headers['cache-control'], 'no-cache');
  for (const id of ['input-mode-panel', 'backdrop-panel', 'quote-job', 'submit-job', 'quote-panel', 'jobs-list', 'stripe-packs', 'get-e3d-link', 'summary-price']) {
    assert.ok(response.body.includes(`id="${id}"`), `studio.html has #${id}`);
  }
  assert.match(response.body, /<link rel="canonical" href="https:\/\/cast\.e3d\.ai\/studio">/);
  assert.match(response.body, /aria-label="Studio steps"/);

  const slash = await invoke(server, { method: 'GET', url: '/studio/?mode=audio' });
  assert.strictEqual(slash.statusCode, 301);
  assert.strictEqual(slash.headers.location, '/studio?mode=audio');

  for (const asset of ['/studio.js', '/studio.css']) {
    const res = await invoke(server, { method: 'GET', url: asset });
    assert.strictEqual(res.statusCode, 200, asset);
  }
});

test('Stripe checkout returns to the site root are handed to /studio with the query string', async () => {
  const server = createServer({
    rootDir: process.cwd(),
    uiDir: path.join(process.cwd(), 'src', 'ui'),
  });

  const success = await invoke(server, { method: 'GET', url: '/?stripe_session_id=cs_test_123' });
  assert.strictEqual(success.statusCode, 302);
  assert.strictEqual(success.headers.location, '/studio?stripe_session_id=cs_test_123');
  const cancelled = await invoke(server, { method: 'GET', url: '/?stripe_cancelled=1' });
  assert.strictEqual(cancelled.statusCode, 302);
  assert.strictEqual(cancelled.headers.location, '/studio?stripe_cancelled=1');
  const plain = await invoke(server, { method: 'GET', url: '/' });
  assert.strictEqual(plain.statusCode, 200);
});

test('no page links to the removed #workspace anchor, and the studio keeps the locked My own clips option', () => {
  const fs = require('fs');
  const uiDir = path.join(process.cwd(), 'src', 'ui');
  for (const file of fs.readdirSync(uiDir).filter((f) => f.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(uiDir, file), 'utf8').replace(/location\.hash === "#workspace"/, '');
    assert.ok(!html.includes('#workspace'), `${file} still links to #workspace`);
  }
  const app = fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8');
  assert.match(app, /id="clips-locked"/);
  assert.match(app, /Needs credits — buy a pack to use your own clips/);
});
