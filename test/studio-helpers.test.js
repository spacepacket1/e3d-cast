'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const H = require('../src/ui/studio-helpers');
const uiDir = path.join(__dirname, '..', 'src', 'ui');

test('the old example topic is recognised and cleared from saved state', () => {
  assert.ok(H.isOldDefaultTopic('Interview a time traveller about wormhole physics'));
  assert.ok(H.isOldDefaultTopic('  Interview a time traveller about wormhole physics \n'));
  assert.ok(!H.isOldDefaultTopic('Interview a time traveller about wormholes'));
  const saved = H.clearOldDefaults({ promptTopic: H.OLD_DEFAULT_TOPIC, cardTopic: H.OLD_DEFAULT_CARD, transcriptText: H.OLD_DEFAULT_TRANSCRIPT });
  assert.deepStrictEqual(saved, { promptTopic: '', cardTopic: '', transcriptText: '' });
  const mine = H.clearOldDefaults({ promptTopic: 'My workout', transcriptText: 'My own script' });
  assert.strictEqual(mine.promptTopic, 'My workout');
  assert.strictEqual(mine.transcriptText, 'My own script');
});

test('app.js no longer pre-fills example copy; it is placeholder-only', () => {
  const app = fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8');
  assert.match(app, /promptTopic: '',/);
  assert.match(app, /cardTopic: '',/);
  assert.match(app, /transcriptText: '',/);
  assert.ok(!app.includes("promptTopic: 'Interview"), 'topic default is empty');
  assert.match(app, /placeholder="e\.g\. Interview a time traveller about wormhole physics"/);
  assert.match(app, /CastHelpers/);
  for (const page of ['studio.html', 'index.html']) {
    const html = fs.readFileSync(path.join(uiDir, page), 'utf8');
    assert.ok(html.indexOf('/studio-helpers.js') !== -1 && html.indexOf('/studio-helpers.js') < html.indexOf('/app.js'), `${page} loads helpers before app.js`);
  }
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'build-ui.js'), 'utf8'), /'studio-helpers\.js'/);
});

test('studio.html has the What will be made summary and hint containers', () => {
  const html = fs.readFileSync(path.join(uiDir, 'studio.html'), 'utf8');
  assert.ok(html.includes('id="what-will-be-made"'));
  assert.strictEqual((html.match(/class="script-hint"/g) || []).length, 2);
});

test('script text while AI mode is selected is flagged', () => {
  assert.ok(H.hasScriptButAiMode({ mode: 'prompt', transcriptText: 'Hello', description: 'x' }));
  assert.ok(H.hasScriptButAiMode({ mode: 'prompt', transcriptText: '', description: 'a'.repeat(201) }));
  assert.ok(H.hasScriptButAiMode({ mode: 'prompt', transcriptText: '', description: 'line one\nline two' }));
  assert.ok(!H.hasScriptButAiMode({ mode: 'prompt', transcriptText: '', description: 'short' }));
  assert.ok(!H.hasScriptButAiMode({ mode: 'transcript', transcriptText: 'Hello', description: 'a'.repeat(300) }));
});

test('Create video needs a confirm only for prompt mode with the old topic or script text', () => {
  assert.ok(H.needsAiConfirm({ mode: 'prompt', promptTopic: H.OLD_DEFAULT_TOPIC, transcriptText: '' }));
  assert.ok(H.needsAiConfirm({ mode: 'prompt', promptTopic: 'cats', transcriptText: 'my script' }));
  assert.ok(!H.needsAiConfirm({ mode: 'prompt', promptTopic: 'cats', transcriptText: '' }));
  assert.ok(!H.needsAiConfirm({ mode: 'transcript', promptTopic: H.OLD_DEFAULT_TOPIC, transcriptText: 'x' }));
});

test('describeWhatWillBeMade covers each input mode and the backdrop', () => {
  const base = { backdrop: 'auto', clips: [] };
  assert.strictEqual(H.describeWhatWillBeMade({ ...base, mode: 'prompt', promptTopic: 'Wormholes' }).input, 'AI will write a script about: "Wormholes"');
  const long = H.describeWhatWillBeMade({ ...base, mode: 'prompt', promptTopic: 'x'.repeat(200) }).input;
  assert.ok(long.endsWith('…"') && long.length < 160);
  const t = H.describeWhatWillBeMade({ ...base, mode: 'transcript', transcriptText: 'one two three ' + 'w '.repeat(100) });
  assert.match(t.input, /^Using your script \(103 words\): "one two three/);
  assert.ok(t.input.includes('…'));
  assert.strictEqual(H.describeWhatWillBeMade({ ...base, mode: 'audio', audioSource: 'url', sourceUrl: 'https://x.test/a.mp3' }).input, 'Using your audio: https://x.test/a.mp3');
  assert.strictEqual(H.describeWhatWillBeMade({ ...base, mode: 'audio', audioSource: 'upload', upload: { fileName: 'a.mp3' } }).input, 'Using your audio: a.mp3');
  assert.strictEqual(H.describeWhatWillBeMade({ ...base, mode: 'card', cardTopic: 'Jamie turns 30' }).input, 'Card about: "Jamie turns 30"');
  assert.strictEqual(H.describeWhatWillBeMade({ ...base, mode: 'card', cardTopic: 'x', backdrop: 'stock' }).background, 'Background: stock footage');
  assert.strictEqual(H.describeWhatWillBeMade({ ...base, mode: 'card', cardTopic: 'x', backdrop: 'nasa' }).background, 'Background: NASA space images');
  assert.strictEqual(H.describeWhatWillBeMade({ ...base, mode: 'card', cardTopic: 'x' }).background, 'Background: automatic');
  const c = H.describeWhatWillBeMade({ mode: 'prompt', promptTopic: 'x', backdrop: 'clips', clips: [{ label: 'muscle-up' }, { label: '' }] });
  assert.strictEqual(c.background, 'Background: your 2 clips');
  assert.strictEqual(c.clips, 'Clips: muscle-up, unnamed clip 2');
});

test('duplicate clip detection uses name+size+lastModified, and name+size in the queue', () => {
  const file = { name: 'IMG_2661.mov', size: 100, lastModified: 5 };
  assert.ok(H.isDuplicateFile(file, [{ fileName: 'IMG_2661.mov', size: 100, lastModified: 5 }], []));
  assert.ok(!H.isDuplicateFile(file, [{ fileName: 'IMG_2661.mov', size: 100, lastModified: 6 }], []));
  assert.ok(!H.isDuplicateFile(file, [{ fileName: 'IMG_2661.mov', size: 101, lastModified: 5 }], []));
  assert.ok(H.isDuplicateFile(file, [], [{ file: { name: 'IMG_2661.mov', size: 100, lastModified: 9 }, status: 'sending' }]));
  assert.ok(!H.isDuplicateFile(file, [], [{ file: { name: 'IMG_2661.mov', size: 100 }, status: 'error' }]));
});
