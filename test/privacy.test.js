'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'privacy.html'), 'utf8');
const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('privacy policy covers data categories, recipients, retention and user controls', () => {
  for (const needle of [
    'Stripe', 'OpenAI', 'Anthropic', 'AssemblyAI', 'Pexels', 'Cloudflare', 'Google Analytics', 'IPFS',
    'AES-256-GCM', 'revocable token', 'one-time upload link', '24 hours after you upload', '30 days', '72 hours', '14 days',
    '24 hours on the free tier', '90 days on Studio', 'do not use your content to train', 'support@e3d.ai', 'account page',
  ]) assert.ok(text.includes(needle), `privacy page is missing: ${needle}`);
  assert.ok(!/interim policy/i.test(text), 'the interim placeholder text is gone');
});

test('retention numbers on the privacy page match the tier limits in the API', () => {
  // The API (e3d-crypto) defines retentionHours: free 24, starter 168, pro 720, studio 2160. Keep this page in step with it.
  assert.ok(text.includes('24 hours on the free tier, 7 days on Starter, 30 days on Pro and 90 days on Studio'));
});
