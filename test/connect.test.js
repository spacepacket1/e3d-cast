'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const { createServer } = require('../src/server/index');

const UI = path.join(__dirname, '..', 'src', 'ui');
const MCP_URL = 'https://cast.e3d.ai/mcp';

test('connect page has the server address, every client snippet, and example prompts', () => {
  const html = fs.readFileSync(path.join(UI, 'connect.html'), 'utf8');
  assert.ok(html.includes(MCP_URL));
  for (const needle of [
    'claude mcp add --transport http cast https://cast.e3d.ai/mcp',
    '.cursor/mcp.json', '"mcpServers"', '.vscode/mcp.json', '"type": "http"',
    'codex mcp add cast --url https://cast.e3d.ai/mcp',
    'copilot mcp add --transport http cast https://cast.e3d.ai/mcp',
    'CAST_CREDIT_KEY=e3d_cast_pay_', 'Authorization: Bearer',
  ]) assert.ok(html.includes(needle), `missing: ${needle}`);
  assert.strictEqual((html.match(/class="prompt-card"/g) || []).length, 3);
  assert.match(html, /<link rel="canonical" href="https:\/\/cast\.e3d\.ai\/connect">/);
  assert.ok(!/<pre>[^<]*e3d_cast_pay_[0-9a-f]{20,}/.test(html), 'no real credit key in the page');
});

test('the connect page is in the sitemap and the navigation of every page', () => {
  assert.match(fs.readFileSync(path.join(UI, 'sitemap.xml'), 'utf8'), /<loc>https:\/\/cast\.e3d\.ai\/connect<\/loc>/);
  for (const file of fs.readdirSync(UI).filter((f) => f.endsWith('.html') && f !== 'upload.html' && f !== 'authorize.html')) {
    const html = fs.readFileSync(path.join(UI, file), 'utf8');
    if (html.includes('<nav class="site-nav"')) assert.ok(html.includes('href="/connect"'), `${file} links to /connect`);
  }
  assert.ok(fs.readFileSync(path.join(UI, 'index.html'), 'utf8').includes('Add Cast to your AI app'));
});

test('server.json is a valid registry manifest for the hosted server', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'server.json'), 'utf8'));
  assert.strictEqual(manifest.name, 'io.github.spacepacket1/e3d-cast');
  assert.ok(manifest.description.length <= 100, 'registry limit is 100 characters');
  assert.deepStrictEqual(manifest.remotes, [{ type: 'streamable-http', url: MCP_URL }]);
  assert.strictEqual(manifest.repository.url, 'https://github.com/spacepacket1/e3d-cast');
});

test('GET /connect serves the connect page (not the app shell), with and without the extension', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-connect-test-'));
  const server = createServer({
    spacepacketApiUrl: 'http://127.0.0.1:1',
    oauthDir: dir,
    publicBaseUrl: 'https://cast.test',
    uploadDir: path.join(dir, 'uploads'),
    publicSamplesDir: path.join(dir, 'samples'),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const p of ['/connect', '/connect.html']) {
      const res = await fetch(base + p);
      assert.strictEqual(res.status, 200, p);
      assert.match(res.headers.get('content-type'), /text\/html/);
      assert.match(await res.text(), /Use Cast from your AI app/, p);
    }
    const home = await (await fetch(`${base}/`)).text();
    assert.ok(!/Use Cast from your AI app/.test(home));
    assert.strictEqual((await fetch(`${base}/connect/../../etc/passwd`)).status, 200); // falls back to the app shell, never a file outside the UI
  } finally {
    await new Promise((r) => server.close(r));
  }
});
