'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const { processNextQueuedJob, buildWorkerManifest } = require('../src/worker/index.js');

test('buildWorkerManifest defaults transcriptionEngine to assemblyai and passes through "local"', async () => {
  const baseJob = {
    jobId: 'cast_job_engine_test',
    inputKind: 'transcript',
    outputPreset: 'youtube',
    tier: 'starter',
    options: { subtitleStyle: 'clean_podcast', transcriptText: 'Host: Hi.' },
  };
  const config = { storageDir: '/tmp/cast-test-storage' };

  const defaultManifest = await buildWorkerManifest(baseJob, config);
  assert.strictEqual(defaultManifest.options.transcriptionEngine, 'assemblyai');

  const localManifest = await buildWorkerManifest(
    { ...baseJob, options: { ...baseJob.options, transcriptionEngine: 'local' } },
    config,
  );
  assert.strictEqual(localManifest.options.transcriptionEngine, 'local');

  const bogusManifest = await buildWorkerManifest(
    { ...baseJob, options: { ...baseJob.options, transcriptionEngine: 'deepgram' } },
    config,
  );
  assert.strictEqual(bogusManifest.options.transcriptionEngine, 'assemblyai');
});

test('worker claims a queued job, runs the runner, and writes artifacts back to the API store', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-worker-'));
  const storageDir = path.join(tempDir, 'storage');
  const uploadDir = path.join(storageDir, 'uploads');
  const manifestDir = path.join(storageDir, 'worker-manifests');
  fs.mkdirSync(path.join(storageDir, 'jobs'), { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(manifestDir, { recursive: true });

  const runnerPath = path.join(tempDir, 'fake-runner.js');
  fs.writeFileSync(runnerPath, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const jobDir = path.join(process.env.CAST_STORAGE_DIR, 'jobs', manifest.jobId);
const artifactDir = path.join(jobDir, 'artifacts');
fs.mkdirSync(artifactDir, { recursive: true });
const videoPath = path.join(artifactDir, 'video.mp4');
const manifestPath = path.join(artifactDir, 'job-manifest.json');
fs.writeFileSync(videoPath, Buffer.from('video bytes'));
fs.writeFileSync(manifestPath, JSON.stringify({ jobId: manifest.jobId }, null, 2));
const artifactManifest = {
  jobId: manifest.jobId,
  localRetentionExpiresAt: '2026-07-01T00:00:00.000Z',
  artifacts: [
    {
      artifactId: 'video',
      type: 'mp4',
      contentType: 'video/mp4',
      bytes: 11,
      sha256: 'sha-video',
      path: videoPath
    },
    {
      artifactId: 'job_manifest',
      type: 'manifest',
      contentType: 'application/json',
      bytes: fs.statSync(manifestPath).size,
      sha256: 'sha-manifest',
      path: manifestPath
    }
  ]
};
fs.writeFileSync(path.join(jobDir, 'artifact-manifest.json'), JSON.stringify(artifactManifest, null, 2));
fs.writeFileSync(path.join(jobDir, 'result.json'), JSON.stringify({
  jobId: manifest.jobId,
  status: 'succeeded',
  finishedAt: '2026-07-01T00:00:00.000Z'
}, null, 2));
console.log(JSON.stringify({ event: 'job.started', jobId: manifest.jobId }));
console.log(JSON.stringify({ event: 'job.progress', phase: 'render', detail: 'Running pod2vid.py' }));
console.log(JSON.stringify({ event: 'job.completed', jobId: manifest.jobId, status: 'succeeded' }));
`);
  fs.chmodSync(runnerPath, 0o755);

  const uploadId = 'cast_upload_test';
  const uploadFile = path.join(uploadDir, `${uploadId}.mp3`);
  fs.writeFileSync(uploadFile, Buffer.from('audio'));
  fs.writeFileSync(path.join(uploadDir, `${uploadId}.json`), JSON.stringify({
    uploadId,
    fileName: 'episode.mp3',
    sizeBytes: 5,
    path: uploadFile,
  }, null, 2));

  const jobPath = path.join(storageDir, 'jobs', 'cast_job_test.json');
  fs.writeFileSync(jobPath, JSON.stringify({
    jobId: 'cast_job_test',
    status: 'queued',
    createdAt: '2026-06-30T00:00:00.000Z',
    inputKind: 'upload',
    inputUri: uploadId,
    outputPreset: 'youtube',
    tier: 'starter',
    options: {
      dryRun: false,
      subtitleStyle: 'developer_demo',
      brandEndCard: true,
      archiveToIpfs: false,
    },
    spentCredits: 500,
    webhookStatus: 'none',
    webhookAttempts: [],
  }, null, 2));

  const job = await processNextQueuedJob({
    storageDir,
    uploadDir,
    manifestDir,
    pollMs: 5,
    timeoutMs: 10_000,
    runnerPath,
    pipelineDir: tempDir,
  });

  assert(job);
  const stored = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
  assert.strictEqual(stored.status, 'succeeded');
  assert.ok(Array.isArray(stored.artifacts));
  assert.ok(stored.artifacts.some((artifact) => artifact.artifactId === 'video'));
  assert.ok(stored.artifacts.some((artifact) => artifact.artifactId === 'manifest'));
  assert.ok(fs.existsSync(path.join(storageDir, 'artifacts', 'cast_job_test', 'video.mp4')));
  // Customers see a plain-language step, never the worker's raw detail (commands, paths, script names).
  assert.strictEqual(stored.progressPhase, 'rendering video');
  assert.ok(!stored.progressDetail);

  // The job is billed as one flat charge for the whole render -- that spend
  // must land entirely on the video artifact, with every other (free
  // byproduct) artifact tagged 0, so per-artifact credit totals stay
  // consistent with job.spentCredits.
  const video = stored.artifacts.find((artifact) => artifact.artifactId === 'video');
  const manifestArtifact = stored.artifacts.find((artifact) => artifact.artifactId === 'manifest');
  assert.strictEqual(video.creditsUsed, 500);
  assert.strictEqual(manifestArtifact.creditsUsed, 0);
  assert.strictEqual(
    stored.artifacts.reduce((sum, artifact) => sum + Number(artifact.creditsUsed || 0), 0),
    stored.spentCredits,
  );
});

test('buildWorkerManifest forwards the backdrop option (auto is the default)', async () => {
  const job = { jobId: 'cast_job_backdrop_test', inputKind: 'transcript', outputPreset: 'transcript_short', tier: 'starter', options: { transcriptText: 'Host: Hi.', backdrop: 'nasa' } };
  assert.strictEqual((await buildWorkerManifest(job, { storageDir: '/tmp/x' })).options.backdrop, 'nasa');
  assert.strictEqual((await buildWorkerManifest({ ...job, options: { transcriptText: 'x', backdrop: 'weird' } }, { storageDir: '/tmp/x' })).options.backdrop, 'auto');
  assert.strictEqual((await buildWorkerManifest({ ...job, options: { transcriptText: 'x', backdrop: 'stock' } }, { storageDir: '/tmp/x' })).options.backdrop, 'stock');
});

test('welcome-tier jobs render watermarked with the short retention window', async () => {
  const base = { jobId: 'cast_job_welcome_wm', inputKind: 'transcript', outputPreset: 'transcript_short', options: { transcriptText: 'Host: Hi.' } };
  const welcome = await buildWorkerManifest({ ...base, tier: 'welcome' }, { storageDir: '/tmp/x' });
  assert.strictEqual(welcome.brandKit.watermarkMode, 'force_on');
  assert.strictEqual(welcome.brandKit.watermarkText, 'cast.e3d.ai');
  assert.strictEqual(welcome.retentionHours, 72);
});

test('a worker limited to music_space ignores other presets, and the default worker can exclude music_space', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-worker-filter-'));
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  const write = (id, preset, createdAt) => fs.writeFileSync(path.join(dir, 'jobs', `${id}.json`), JSON.stringify({ jobId: id, status: 'queued', outputPreset: preset, inputKind: 'transcript', createdAt, options: {} }));
  write('cast_job_a1', 'transcript_short', '2026-01-01T00:00:00Z');
  write('cast_job_b2', 'music_space', '2026-01-02T00:00:00Z');
  const peek = (config) => {
    const { readQueuedJobsForTest } = require('../src/worker/index.js');
    return readQueuedJobsForTest(dir, config).map((j) => j.jobId);
  };
  assert.deepStrictEqual(peek({ onlyPresets: ['music_space'], excludePresets: [] }), ['cast_job_b2']);
  assert.deepStrictEqual(peek({ onlyPresets: null, excludePresets: ['music_space'] }), ['cast_job_a1']);
  assert.deepStrictEqual(peek({ onlyPresets: null, excludePresets: [] }), ['cast_job_a1', 'cast_job_b2']);
});

test('buildWorkerManifest passes a cleaned, length-limited direction for music videos only as text', async () => {
  const job = { jobId: 'cast_job_direction_test', inputKind: 'transcript', outputPreset: 'music_space', tier: 'starter', options: { transcriptText: 'x', direction: '  calm\u0000 and warm ' + 'x'.repeat(900) } };
  const m = await buildWorkerManifest(job, { storageDir: '/tmp/x' });
  assert.strictEqual(typeof m.options.direction, 'string');
  assert.ok(m.options.direction.length <= 500);
  assert.ok(!m.options.direction.includes('\u0000'));
  assert.ok(m.options.direction.startsWith('calm  and warm'));
  assert.strictEqual((await buildWorkerManifest({ ...job, options: { transcriptText: 'x', direction: { a: 1 } } }, { storageDir: '/tmp/x' })).options.direction, undefined);
  assert.strictEqual((await buildWorkerManifest({ ...job, options: { transcriptText: 'x' } }, { storageDir: '/tmp/x' })).options.direction, undefined);
});

test('a failing runner\'s reported error code and message reach the job; a silent crash still says it exited', async () => {
  async function runWith(script) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-worker-fail-'));
    const storageDir = path.join(dir, 'storage');
    fs.mkdirSync(path.join(storageDir, 'jobs'), { recursive: true });
    const runnerPath = path.join(dir, 'fake-runner.js');
    fs.writeFileSync(runnerPath, `#!/usr/bin/env node\n${script}\n`);
    fs.chmodSync(runnerPath, 0o755);
    const jobPath = path.join(storageDir, 'jobs', 'cast_job_fail.json');
    fs.writeFileSync(jobPath, JSON.stringify({ jobId: 'cast_job_fail', status: 'queued', createdAt: '2026-12-07T00:00:00.000Z', inputKind: 'transcript', outputPreset: 'transcript_short', tier: 'starter', options: { transcriptText: 'Host: Hi.' }, spentCredits: 100, webhookStatus: 'none', webhookAttempts: [] }));
    await processNextQueuedJob({ storageDir, uploadDir: path.join(storageDir, 'uploads'), manifestDir: path.join(storageDir, 'm'), pollMs: 5, timeoutMs: 10_000, runnerPath, pipelineDir: dir });
    return JSON.parse(fs.readFileSync(jobPath, 'utf8'));
  }

  const reported = await runWith(`console.log(JSON.stringify({ event: 'job.completed', status: 'failed', errorCode: 'ERR_MANIFEST_VALIDATION', errorMessage: 'music_space supports tracks up to 60 seconds; this track is 106 seconds.' }));\nprocess.exit(1);`);
  assert.strictEqual(reported.status, 'failed');
  assert.strictEqual(reported.errorCode, 'ERR_MANIFEST_VALIDATION');
  assert.strictEqual(reported.errorMessage, 'music_space supports tracks up to 60 seconds; this track is 106 seconds.');

  const silent = await runWith('process.exit(3);');
  assert.strictEqual(silent.errorCode, 'ERR_WORKER_EXIT');
  assert.strictEqual(silent.errorMessage, 'Worker exited with code 3');

  const bogus = await runWith(`console.log(JSON.stringify({ event: 'job.completed', status: 'failed', errorCode: 'not a code', errorMessage: 'x' }));\nprocess.exit(1);`);
  assert.strictEqual(bogus.errorCode, 'ERR_WORKER_EXIT', 'malformed codes are ignored');
});
