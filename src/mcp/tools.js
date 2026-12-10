'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { CastApiError, redact } = require('./client');
const { createUploadTools } = require('./uploads');

const SUBTITLE_STYLES = ['clean_podcast', 'bold_mobile', 'finance_signal', 'developer_demo', 'news_brief', 'minimal_subtitles'];
const PRESETS = ['short', 'youtube', 'tts_video', 'transcript_short', 'transcript_video', 'music_space'];
const TIERS = ['free', 'starter', 'pro', 'studio'];
const KINDS = ['prompt', 'card', 'transcript', 'url', 'audio_file', 'upload'];
const BACKDROPS = ['auto', 'stock', 'nasa', 'clips'];
const MAX_CLIPS = 10;
const UPLOAD_ID_RE = /^cast_upload_[0-9a-f]{16}$/;
const MAX_AUDIO_FILE_BYTES = 80 * 1024 * 1024;
const AUDIO_TYPES = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac' };
const OCCASIONS = ['birthday', 'congratulations', 'custom'];
const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);
const JOB_ID = /^cast_job_[0-9a-f]{8,64}$/;
const ARTIFACT_ID = /^[a-z][a-z0-9_]{0,40}$/;

const ACCOUNT_URL = 'https://cast.e3d.ai/account.html';

// Longest track a music video accepts. The API and the pod2vid worker enforce it too (same env name, keep in step);
// checking it here as well gives the caller a clear answer before any spend.
const MUSIC_MAX_SECONDS = Number(process.env.CAST_MUSIC_MAX_SECONDS) || 60;

// cast_make_video spends without the caller naming a ceiling, so it has a default one: short renders are cheap,
// everything else (music videos, YouTube-length) gets a little more room. Never above the server's hard cap.
const SHORT_PRESETS = new Set(['short', 'transcript_short']);
const DEFAULT_MAX_SHORT = 200;
const DEFAULT_MAX_OTHER = 400;
function defaultMaxCredits(args, hardCap) {
  const preset = args.preset || defaultPreset(args.kind);
  return Math.min(SHORT_PRESETS.has(preset) ? DEFAULT_MAX_SHORT : DEFAULT_MAX_OTHER, hardCap);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message) {
  const error = new Error(message);
  error.userFacing = true;
  return error;
}

// ---- request building ---------------------------------------------------

function defaultPreset(kind) {
  return (kind === 'url' || kind === 'audio_file' || kind === 'upload') ? 'short' : 'transcript_short';
}

function validateRequest(args, ctx = {}) {
  const kind = args.kind;
  if (!KINDS.includes(kind)) throw fail(`kind must be one of: ${KINDS.join(', ')}`);
  const preset = args.preset || defaultPreset(kind);
  if (!PRESETS.includes(preset)) throw fail(`preset must be one of: ${PRESETS.join(', ')}`);
  if (preset === 'music_space' && kind !== 'url' && kind !== 'audio_file' && kind !== 'upload') throw fail('music_space needs kind "url" (a link to an mp3/audio file), kind "upload" (hosted server: a file the user uploaded through cast_request_upload) or kind "audio_file" (a local file path, local MCP server only)');
  if (kind === 'audio_file' && ctx.hosted) throw fail('kind "audio_file" reads a file from this machine, so it only works with the local MCP server. With the hosted server, call cast_request_upload to get a link where the user can upload the file (then kind "upload"), or use a public https URL with kind "url".');
  if (kind === 'upload' && !ctx.hosted) throw fail('kind "upload" is for the hosted server (cast_request_upload). On the local server use kind "audio_file" with a file path.');
  if (args.backdrop !== undefined && !BACKDROPS.includes(args.backdrop)) throw fail(`backdrop must be one of: ${BACKDROPS.join(', ')}`);
  if (args.direction !== undefined) {
    if (typeof args.direction !== 'string' || args.direction.length > 500) throw fail('direction must be text of at most 500 characters');
    if (preset !== 'music_space' && args.direction.trim()) throw fail('direction only applies to preset music_space');
  }
  if (preset === 'music_space' && args.backdrop !== undefined) throw fail('backdrop does not apply to music_space (it always flies through the NASA images)');
  if (args.clips !== undefined && args.backdrop !== 'clips') throw fail('clips only applies with backdrop "clips"');
  if (args.backdrop === 'clips') {
    if (!ctx.hosted) throw fail('backdrop "clips" (the user\'s own video clips) works with the hosted Cast connector only, where the user uploads clips through an upload link with purpose footage.');
    if (!Array.isArray(args.clips) || args.clips.length < 1 || args.clips.length > MAX_CLIPS) throw fail(`clips must list between 1 and ${MAX_CLIPS} clips, each with an upload_id from an upload link with purpose footage`);
    for (const clip of args.clips) {
      if (!clip || typeof clip !== 'object' || !UPLOAD_ID_RE.test(String(clip.upload_id || '').trim())) throw fail('every clip needs an upload_id like cast_upload_ followed by 16 hex characters');
      if (clip.label !== undefined && (typeof clip.label !== 'string' || clip.label.length > 60)) throw fail('a clip label is text of at most 60 characters');
    }
  }
  const tier = args.tier || 'starter';
  if (!TIERS.includes(tier)) throw fail(`tier must be one of: ${TIERS.join(', ')}`);
  if (args.subtitle_style !== undefined && !SUBTITLE_STYLES.includes(args.subtitle_style)) {
    throw fail(`subtitle_style must be one of: ${SUBTITLE_STYLES.join(', ')}`);
  }
  if (args.occasion !== undefined && !OCCASIONS.includes(args.occasion)) {
    throw fail(`occasion must be one of: ${OCCASIONS.join(', ')}`);
  }
  const need = { prompt: 'topic', card: 'topic', transcript: 'transcript', url: 'url', audio_file: 'path', upload: 'upload_id' }[kind];
  const value = args[need];
  if (typeof value !== 'string' || !value.trim()) throw fail(`${need} is required when kind is "${kind}"`);
  if (value.length > 200000) throw fail(`${need} is too long`);
  if (kind === 'upload' && !/^cast_upload_[0-9a-f]{16}$/.test(value.trim())) throw fail('upload_id must look like cast_upload_ followed by 16 hex characters (from cast_request_upload)');
  if (kind === 'url') {
    let parsed;
    try { parsed = new URL(value); } catch (_error) { throw fail('url must be a valid https URL to an audio file'); }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw fail('url must be http(s)');
  }
  return { kind, preset, tier, value: value.trim() };
}

function baseOptions(args, extra = {}, ctx = {}) {
  const options = { subtitleStyle: args.subtitle_style || 'bold_mobile', ...extra };
  if (args.backdrop) options.backdrop = args.backdrop;
  if (args.backdrop === 'clips') {
    if (!ctx.clips || !ctx.clips.length) throw fail('internal: the clips were not resolved');
    options.clips = ctx.clips.map((c) => ({ uploadId: c.uploadId, label: c.label }));
  }
  if (typeof args.direction === 'string' && args.direction.trim()) options.direction = args.direction.trim();
  return options;
}

// For an uploaded file the length is already known (the upload store probed it). A music video longer than the cap
// would be charged and then fail in the worker, so refuse it here, and send the real length so the API's own check
// (options.expectedOutputDurationSeconds) applies at quote and at submit.
function uploadOptions(preset, upload) {
  const seconds = Number(upload && upload.durationSeconds);
  if (preset !== 'music_space' || !Number.isFinite(seconds) || seconds <= 0) return {};
  if (seconds > MUSIC_MAX_SECONDS) {
    throw fail(`Nothing spent. This track is ${Math.round(seconds)} seconds long, and music videos (music_space) accept tracks up to ${MUSIC_MAX_SECONDS} seconds for now. ` +
      `Ask the user for a shorter clip (${MUSIC_MAX_SECONDS} seconds or less), then call cast_request_upload for a new link.`);
  }
  return { expectedOutputDurationSeconds: Math.ceil(seconds) };
}

function readAudioFile(filePath) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (_error) { throw fail(`audio file not found: ${filePath}`); }
  if (!stat.isFile()) throw fail(`not a file: ${filePath}`);
  const ext = path.extname(filePath).toLowerCase();
  if (!AUDIO_TYPES[ext]) throw fail(`unsupported audio type "${ext}". Use one of: ${Object.keys(AUDIO_TYPES).join(' ')}`);
  if (stat.size > MAX_AUDIO_FILE_BYTES) throw fail(`audio file is ${Math.round(stat.size / 1048576)} MB; the limit is ${MAX_AUDIO_FILE_BYTES / 1048576} MB`);
  return { ext, size: stat.size, contentType: AUDIO_TYPES[ext] };
}

function buildQuote(args, ctx = {}) {
  const { kind, preset, tier, value } = validateRequest(args, ctx);
  if (kind === 'upload') {
    return { path: '/api/cast/jobs/quote', body: { input: { kind: 'upload', uploadId: ctx.upload.uploadId, sizeBytes: ctx.upload.sizeBytes }, preset, tier, options: baseOptions(args, uploadOptions(preset, ctx.upload), ctx) } };
  }
  if (kind === 'audio_file') {
    const file = readAudioFile(value);
    // a quote never uploads anything; the id only has to be well-formed
    return { path: '/api/cast/jobs/quote', body: { input: { kind: 'upload', uploadId: 'cast_upload_quote', sizeBytes: file.size }, preset, tier, options: baseOptions(args, {}, ctx) } };
  }
  if (kind === 'prompt' || kind === 'card') {
    const body = { preset, tier, options: baseOptions(args, {}, ctx), topic: value };
    if (kind === 'card') body.cardOccasion = args.occasion || 'birthday';
    return { path: '/api/cast/prompt-to-podcast/quote', body };
  }
  const input = kind === 'transcript' ? { kind: 'transcript', text: value } : { kind: 'url', url: value };
  return { path: '/api/cast/jobs/quote', body: { input, preset, tier, options: baseOptions(args, {}, ctx) } };
}

function buildSubmit(args, ctx = {}) {
  const { kind, preset, tier, value } = validateRequest(args, ctx);
  const options = baseOptions(args, {
    dryRun: args.dry_run === true,
    brandEndCard: args.end_card !== false,
    archiveToIpfs: false,
    generateThumbnail: true,
    publish: false,
  }, ctx);
  if (args.title) options.title = String(args.title).slice(0, 200);
  if (args.description) options.description = String(args.description).slice(0, 2000);
  if (kind === 'prompt' || kind === 'card') {
    const body = { preset, tier, options, topic: value };
    if (kind === 'card') body.cardOccasion = args.occasion || 'birthday';
    return { path: '/api/cast/prompt-to-podcast', body };
  }
  if (kind === 'transcript') {
    // The worker renders options.transcriptText for transcript jobs. Without it the job renders the placeholder
    // "Transcript redacted in queue record", so send the text in both places.
    options.transcriptText = value;
    return { path: '/api/cast/jobs', body: { input: { kind: 'transcript', text: value }, preset, tier, options } };
  }
  options.transcriptionEngine = 'assemblyai';
  if (kind === 'audio_file' || kind === 'upload') {
    if (!ctx.upload) throw fail('internal: the audio file was not uploaded');
    Object.assign(options, uploadOptions(preset, ctx.upload));
    return { path: '/api/cast/jobs', body: { input: { kind: 'upload', uploadId: ctx.upload.uploadId, sizeBytes: ctx.upload.sizeBytes }, preset, tier, options } };
  }
  return { path: '/api/cast/jobs', body: { input: { kind: 'url', url: value }, preset, tier, options } };
}

function idempotencyKey(args, built) {
  if (args.idempotency_key) {
    if (!/^[A-Za-z0-9._:-]{8,100}$/.test(args.idempotency_key)) throw fail('idempotency_key must be 8-100 characters: letters, digits, . _ : -');
    return args.idempotency_key;
  }
  // Identical requests inside the same 10-minute window dedupe, so a retried tool call never double-spends.
  const bucket = Math.floor(Date.now() / (10 * 60 * 1000));
  const digest = crypto.createHash('sha256').update(JSON.stringify([built.path, built.keyBody || built.body, bucket])).digest('hex').slice(0, 24);
  return `mcp-${digest}`;
}

// ---- formatting ---------------------------------------------------------

function ok(text, data) {
  const result = { content: [{ type: 'text', text }] };
  if (data !== undefined) result.structuredContent = data;
  return result;
}

function failureText(data) {
  let text = data.error ? ` Error: ${data.error}${data.error_code ? ` (${data.error_code})` : ''}.` : ' Cast gave no reason.';
  if (data.credits_refunded) text += ` ${data.credits_refunded} credits were refunded.`;
  else if (data.status === 'failed') text += ' Credits for a failed job are refunded automatically; check cast_get_balance.';
  return text;
}

function summarizeArtifacts(artifacts) {
  return (artifacts || []).map((a) => ({
    artifact_id: a.artifactId,
    type: a.type,
    content_type: a.contentType,
    bytes: a.bytes,
    expires_at: a.expiresAt,
    sha256: a.sha256,
  }));
}

// ---- tools --------------------------------------------------------------

function createTools({ client, config, hooks = {}, hosted = null }) {
  const hardCap = config.maxCredits;
  const downloadDir = config.downloadDir;
  // Clients give up on a tool call after a while (claude.ai's connector timed out on cast_make_video calls of about
  // 30 s and more, after the credits were spent), so the hosted server keeps each call inside a time budget: waiting
  // stops early and the caller gets the job id and a cast_get_job next step instead of a timeout.
  const callBudgetMs = (Number(config.callBudgetSeconds) || 0) * 1000;
  const maxWait = Math.min(config.maxWaitSeconds || 120, callBudgetMs ? Math.max(1, Math.floor(callBudgetMs / 1000) - 5) : Infinity);
  const nextWait = Math.min(90, maxWait);
  const SAFETY_MS = 3000;
  function remainingWaitMs(startedAt, requestedMs) {
    if (!callBudgetMs) return requestedMs;
    return Math.max(0, Math.min(requestedMs, callBudgetMs - (Date.now() - startedAt) - SAFETY_MS));
  }

  // The user's own clips (backdrop "clips", hosted only): each must be a ready clip owned by this caller's credit key.
  // The check happens here, before anything is quoted or spent; the API does not look at upload ownership.
  function resolveClips(args) {
    if (args.backdrop !== 'clips' || !hosted || !hosted.uploads) return undefined;
    validateRequest(args, { hosted: true });
    return args.clips.map((entry) => {
      const held = hosted.uploads.resolveClip(String(entry.upload_id).trim());
      const label = String(entry.label || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || held.label || 'Clip';
      return { uploadId: held.uploadId, label, durationSeconds: held.durationSeconds };
    });
  }

  async function uploadAudioFile(filePath) {
    const file = readAudioFile(filePath);
    const data = fs.readFileSync(filePath).toString('base64');
    const up = await client.json('/ui-api/uploads', {
      method: 'POST',
      body: { fileName: path.basename(filePath), contentType: file.contentType, dataBase64: data },
    });
    if (!up || !up.uploadId) throw fail('Cast did not accept the audio upload. Nothing was spent.');
    return { uploadId: up.uploadId, sizeBytes: up.sizeBytes, digest: crypto.createHash('sha256').update(data).digest('hex') };
  }

  // ---- shared by cast_create_video and cast_make_video ----
  // Quotes, enforces the ceiling, starts the job. Returns { refused: true, estimate } (nothing spent) or the started job.
  async function startVideo(args, max) {
    if (config.readOnly) throw fail('This Cast MCP server is in read-only mode (CAST_MCP_READ_ONLY). It cannot create videos.');
    if (!client.hasKey) {
      throw fail(`No credit key configured. Set CAST_CREDIT_KEY in the MCP server environment. Get credits at ${ACCOUNT_URL}`);
    }
    if (!Number.isInteger(max) || max < 1) throw fail('max_credits is required: the most credits you are willing to spend, as a whole number');
    if (max > hardCap) throw fail(`max_credits ${max} is above this server's limit of ${hardCap} (CAST_MCP_MAX_CREDITS)`);

    const heldUpload = args.kind === 'upload' && hosted && hosted.uploads ? hosted.uploads.resolve(String(args.upload_id || '').trim()) : undefined;
    const heldClips = resolveClips(args);
    const quoteReq = buildQuote(args, { hosted: !!hosted, upload: heldUpload, clips: heldClips });
    const quote = await client.json(quoteReq.path, { method: 'POST', body: quoteReq.body });
    const estimate = Number(quote.estimatedCredits);
    if (!Number.isFinite(estimate)) throw fail('Cast returned a quote without a price, so nothing was spent. Try again.');
    if (estimate > max) return { refused: true, estimate };

    if (hooks.beforeSpend) await hooks.beforeSpend(estimate);

    const ctx = { hosted: !!hosted, upload: heldUpload, clips: heldClips };
    if (args.kind === 'audio_file') ctx.upload = await uploadAudioFile(String(args.path).trim());
    const built = buildSubmit(args, ctx);
    // a retry re-uploads and gets a new upload id; key the de-duplication on the file's content instead
    if (ctx.upload) built.keyBody = { ...built.body, input: { kind: 'upload', sha256: ctx.upload.digest } };
    const key = idempotencyKey(args, built);
    const job = await client.json(built.path, {
      method: 'POST',
      body: built.body,
      auth: true,
      headers: { 'idempotency-key': key },
    });
    // Prompt and card jobs are charged twice: the script (generationCreditsSpent) and the render (spentCredits).
    const renderCredits = Number(job.spentCredits) || 0;
    const generationCredits = Number(job.generationCreditsSpent) || 0;
    const spentCredits = renderCredits + generationCredits;
    if (hooks.afterSpend) hooks.afterSpend(spentCredits);
    const data = {
      job_id: job.jobId,
      status: job.status,
      spent_credits: spentCredits,
      balance_credits: job.balance && job.balance.credits,
      estimated_seconds: job.estimatedDurationSeconds,
      idempotency_key: key,
    };
    if (generationCredits) Object.assign(data, { script_credits: generationCredits, render_credits: renderCredits });
    if (typeof job.generatedText === 'string') data.script_preview = job.generatedText.slice(0, 1200);
    return { refused: false, job, data, estimate };
  }

  // Polls a job until it is finished or waitMs has passed.
  async function waitForJob(jobId, waitMs, ctx) {
    const deadline = Date.now() + waitMs;
    let job;
    for (;;) {
      job = await client.json(`/api/cast/jobs/${jobId}`, { auth: true });
      if (TERMINAL.has(job.status) || Date.now() >= deadline) break;
      if (ctx && ctx.cancelled && ctx.cancelled()) break;
      await sleep(Math.min(config.pollMs || 4000, Math.max(0, deadline - Date.now())));
    }
    return job;
  }

  async function listArtifacts(jobId) {
    const list = await client.json(`/api/cast/jobs/${jobId}/artifacts`, { auth: true });
    return list.artifacts || list;
  }

  // The status fields every job-reporting tool returns. A succeeded job also lists its files.
  async function jobData(jobId, job) {
    const data = { job_id: jobId, status: job.status };
    if (job.progress !== undefined) data.progress = job.progress;
    // The API reports a failure as errorCode + errorMessage (the worker's reason, e.g. a track over the music cap).
    const message = job.errorMessage || (typeof job.error === 'string' ? job.error : job.error ? JSON.stringify(job.error) : '');
    if (message) data.error = String(message).slice(0, 500);
    if (job.errorCode) data.error_code = String(job.errorCode).slice(0, 80);
    if (job.creditsRefunded) data.credits_refunded = Number(job.refundedCredits) || Number(job.spentCredits) || 0;
    if (job.status === 'succeeded') {
      const artifacts = await listArtifacts(jobId);
      data.artifacts = summarizeArtifacts(artifacts);
      const video = artifacts.find((a) => a.artifactId === 'video');
      if (video && hosted) {
        const link = hosted.makeDownloadLink(jobId, 'video', video);
        data.download_url = link.url;
        data.download_expires_in_seconds = link.expiresInSeconds;
      }
    }
    return data;
  }

  async function downloadArtifact(jobId, artifactId) {
    const artifacts = await listArtifacts(jobId);
    const meta = artifacts.find((a) => a.artifactId === artifactId);
    if (!meta) throw fail(`No artifact "${artifactId}" on this job. Available: ${artifacts.map((a) => a.artifactId).join(', ') || 'none (is the job finished?)'}`);
    if (meta.bytes > config.maxDownloadBytes) throw fail(`That file is ${meta.bytes} bytes, above the ${config.maxDownloadBytes} byte download limit (CAST_MCP_MAX_DOWNLOAD_MB).`);

    const extension = { mp4: 'mp4', srt: 'srt', thumbnail: 'png', manifest: 'json', metadata: 'json', social_copy: 'json', transcript: 'txt' }[meta.type] || 'bin';
    fs.mkdirSync(downloadDir, { recursive: true });
    const finalPath = path.join(downloadDir, `${jobId}-${artifactId}.${extension}`);
    const partPath = `${finalPath}.part`;

    const response = await client.raw(`/api/cast/jobs/${jobId}/artifacts/${artifactId}`, { auth: true });
    if (!response.ok) throw new CastApiError(`Download failed: HTTP ${response.status}`, { status: response.status });
    if (!response.body) throw fail('Cast returned an empty download');

    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const counter = async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > config.maxDownloadBytes) throw fail('Download exceeded the size limit and was stopped');
        hash.update(chunk);
        yield chunk;
      }
    };
    try {
      await pipeline(Readable.fromWeb(response.body), counter, fs.createWriteStream(partPath));
    } catch (error) {
      fs.rmSync(partPath, { force: true });
      throw error;
    }
    const digest = hash.digest('hex');
    if (meta.sha256 && digest !== meta.sha256) {
      fs.rmSync(partPath, { force: true });
      throw fail('The downloaded file did not match its published SHA-256, so it was discarded. Try again.');
    }
    fs.renameSync(partPath, finalPath);
    return { path: finalPath, bytes, sha256: digest, artifact_id: artifactId, type: meta.type };
  }

  const requestProps = {
    kind: { type: 'string', enum: KINDS, description: 'What you are giving Cast. "prompt": a one-line topic, Cast writes the script. "card": same, as a greeting card. "transcript": your own script text. "url": a public link to an audio file. "upload" (hosted server): a file the user uploaded through an upload link. "audio_file": an audio file on this machine (local MCP server only).' },
    topic: { type: 'string', description: 'For kind "prompt" or "card": what the video is about, in one or two sentences.' },
    transcript: { type: 'string', description: 'For kind "transcript": the script, ideally as "Host: ...\\nGuest: ..." lines.' },
    url: { type: 'string', description: 'For kind "url": public https link to the source audio.' },
    upload_id: { type: 'string', description: 'For kind "upload" (hosted server): the upload_id of a file the user has uploaded through an upload link and that is ready.' },
    path: { type: 'string', description: 'For kind "audio_file" (local MCP server only): path to an mp3, m4a, wav or mp4 file on this machine. Cast uploads it for you.' },
    direction: { type: 'string', maxLength: 500, description: 'Only for preset music_space: tell the music video how to behave, in plain words, e.g. "calm and slow, warm colours, two black holes late in the song, only a short time inside each". Cast turns it into a bounded plan (order and length of nebulae, wormholes and black holes, camera energy, warm or cool colours). It can only steer those things, nothing else, and without it you get the default journey.' },
    backdrop: { type: 'string', enum: BACKDROPS, description: 'Background visuals for transcript-style videos (prompt, card, transcript, or audio with captions). auto (default): AI-picked stock video clips, but lines about space (galaxies, nebulae, black holes, planets...) get NASA/ESA/CSA Hubble and Webb images. stock: stock clips only. nasa: Hubble and Webb images for every line. clips (hosted server, paid credits only): the user\'s own uploaded video clips, one chosen for each line by its label; needs clips and costs a small fee per clip. Not used by music_space.' },
    clips: { type: 'array', minItems: 1, maxItems: MAX_CLIPS, description: 'Only with backdrop "clips": the user\'s own video clips, each uploaded through an upload link with purpose footage. The label (at most 60 characters, such as "muscle-up") is what Cast uses to choose a clip for each line.', items: { type: 'object', properties: { upload_id: { type: 'string', description: 'The upload_id of a ready clip, like cast_upload_0123abcd...' }, label: { type: 'string', maxLength: 60, description: 'Optional. A short name for what the clip shows. Defaults to the label the user gave when uploading.' } }, required: ['upload_id'], additionalProperties: false } },
    occasion: { type: 'string', enum: OCCASIONS, description: 'For kind "card": default birthday.' },
    preset: { type: 'string', enum: PRESETS, description: `Output format. short is 9:16, youtube is 16:9, music_space is a 16:9 music video: a flight through Hubble and Webb nebulae, wormholes and a black hole synced to the track (kind url, upload or audio_file; the track must be ${MUSIC_MAX_SECONDS} seconds or shorter for now, and an uploaded track that is longer is refused before any spend; no transcription). Default transcript_short (prompt/card/transcript) or short (url, upload).` },
    tier: { type: 'string', enum: TIERS, description: 'Default starter.' },
    subtitle_style: { type: 'string', enum: SUBTITLE_STYLES, description: 'Caption style. Default bold_mobile.' },
  };

  const tools = [
    {
      name: 'cast_capabilities',
      title: 'What Cast can make',
      description: 'Describe what Cast can do: input kinds, output presets, tier limits and caption styles. Free, needs no credit key.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler() {
        const caps = await client.json('/api/cast/capabilities');
        const data = {
          inputs: caps.inputs,
          presets: caps.presets,
          backdrops: caps.backdrops,
          caption_styles: SUBTITLE_STYLES,
          card_occasions: caps.promptToPodcast && caps.promptToPodcast.cardOccasions,
          tiers: (caps.tiers || []).map((t) => ({
            id: t.id,
            max_transcript_chars: t.maxTranscriptChars,
            max_output_seconds: t.maxOutputDurationSeconds,
            concurrency: t.concurrency,
            watermarked: t.watermarked,
            retention_hours: t.retentionHours,
          })),
        };
        if (caps.clips && hosted) {
          data.clips = {
            max_clips: caps.clips.maxClips,
            max_label_chars: caps.clips.maxLabelChars,
            fee_credits_per_clip: caps.clips.feeCreditsPerClip,
            free_first_video: caps.clips.freeWelcomeTier === true,
            note: 'Hosted server only: backdrop "clips" with clips from an upload link (purpose footage). Needs purchased credits.',
          };
        }
        const welcome = caps.welcomeOffer;
        if (welcome && welcome.available) {
          data.free_first_video = {
            available: true,
            credits: welcome.credits,
            note: 'New users can get one free watermarked short video with no signup at https://cast.e3d.ai (type a topic on the homepage). The key shown afterwards works in this connector.',
          };
        }
        return ok(JSON.stringify(data, null, 2), data);
      },
    },
    {
      name: 'cast_get_balance',
      title: 'Credit balance',
      description: 'Returns the credit balance for the connected Cast credit key. Free. Credits are sold at https://cast.e3d.ai/account.html.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler() {
        const balance = await client.json('/api/payments/credits/balance?product=cast', { auth: true });
        const data = { credits: balance.credits };
        return ok(`${Number(balance.credits).toLocaleString()} credits. Buy more or manage your key at ${ACCOUNT_URL}`, data);
      },
    },
    {
      name: 'cast_quote',
      title: 'Get a price quote',
      description: 'Estimates the credit cost of a video before it is made. Free, spends nothing, needs no credit key. For prompt and card jobs the render part is an estimate that depends on the generated script length.',
      inputSchema: {
        type: 'object',
        properties: requestProps,
        required: ['kind'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler(args) {
        const built = buildQuote(args, { hosted: !!hosted, upload: args.kind === 'upload' && hosted && hosted.uploads ? hosted.uploads.resolve(String(args.upload_id || '').trim()) : undefined, clips: resolveClips(args) });
        const quote = await client.json(built.path, { method: 'POST', body: built.body });
        const credits = quote.estimatedCredits;
        const fee = Number(quote.clipFeeCredits);
        const feeText = Number.isFinite(fee) && fee > 0 ? ` This includes ${fee} credits for ${quote.clipCount} clip${quote.clipCount === 1 ? '' : 's'} (${quote.clipFeeCreditsPerClip} each).` : '';
        const text = `Estimated cost: ${credits} credits${quote.note ? `. ${quote.note}` : ''}.${feeText}`.replace('..', '.');
        const data = { estimated_credits: credits, quote };
        if (Number.isFinite(fee) && fee > 0) Object.assign(data, { clip_fee_credits: fee, clip_count: quote.clipCount, clip_fee_credits_per_clip: quote.clipFeeCreditsPerClip });
        return ok(text, data);
      },
    },
    {
      name: 'cast_create_video',
      title: 'Start a video (explicit spend limit)',
      description: 'Starts a video render. Spends credits from the connected credit key, up to the required max_credits; a quote above max_credits is refused before any spend. Returns a job id immediately. Renders take about one to two minutes (music videos longer). A failed job is refunded. Does not publish or email anything.',
      inputSchema: {
        type: 'object',
        properties: {
          ...requestProps,
          max_credits: { type: 'integer', minimum: 1, maximum: hardCap, description: `Most credits you are willing to spend on this video (required, at most ${hardCap}). The job is refused before any spend if the quote is higher.` },
          title: { type: 'string', description: 'Optional video title.' },
          description: { type: 'string', description: 'Optional description.' },
          end_card: { type: 'boolean', description: 'Append the "Made with Cast" end card. Default true.' },
          dry_run: { type: 'boolean', description: 'Run a watermarked preview that does not render a real video. Default false.' },
          idempotency_key: { type: 'string', description: 'Optional. Reuse the same key to safely retry without paying twice. By default identical requests within 10 minutes are de-duplicated.' },
        },
        required: ['kind', 'max_credits'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      spends: true,
      async handler(args) {
        const started = await startVideo(args, args.max_credits);
        if (started.refused) {
          throw fail(`Nothing spent. The estimate is ${started.estimate} credits, which is above your max_credits of ${args.max_credits}. Raise max_credits or shorten the input.`);
        }
        const { job, data } = started;
        const text = `Started ${job.jobId} (${job.status}). Spent ${data.spent_credits} credits, ${data.balance_credits} left. ` +
          `Next: call cast_get_job with job_id "${job.jobId}" and wait_seconds ${nextWait} to wait for the render.`;
        return ok(text, data);
      },
    },
    {
      name: 'cast_make_video',
      title: 'Make a video',
      description: 'Makes a finished video from a topic, a script, or an audio file or link in one call: it quotes, starts the render, waits up to wait_seconds, and returns the result. Spends credits. max_credits is optional and defaults to 200 for short videos (preset short or transcript_short) and 400 for other presets; if the quote is higher, nothing is spent and the price is returned. Long renders (youtube, music_space) can still be running when the call returns, and the result then carries the job id. A finished video comes back as a download link (hosted) or a saved file path (local). Does not publish or email anything.',
      inputSchema: {
        type: 'object',
        properties: {
          ...requestProps,
          max_credits: { type: 'integer', minimum: 1, maximum: hardCap, description: `Optional. Most credits to spend (at most ${hardCap}). Default 200 for short and transcript_short, 400 for other presets.` },
          wait_seconds: { type: 'integer', minimum: 0, maximum: maxWait, description: `How long to wait for the render before returning (max ${maxWait}s). Default ${nextWait}.` },
          title: { type: 'string', description: 'Optional video title.' },
          description: { type: 'string', description: 'Optional description.' },
          end_card: { type: 'boolean', description: 'Append the "Made with Cast" end card. Default true.' },
          dry_run: { type: 'boolean', description: 'Run a watermarked preview that does not render a real video. Default false.' },
          idempotency_key: { type: 'string', description: 'Optional. Reuse the same key to safely retry without paying twice. By default identical requests within 10 minutes are de-duplicated.' },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      spends: true,
      async handler(args, ctx) {
        const calledAt = Date.now();
        const max = args.max_credits === undefined ? defaultMaxCredits(args, hardCap) : args.max_credits;
        const started = await startVideo(args, max);
        if (started.refused) {
          const data = { status: 'needs_confirmation', estimated_credits: started.estimate, max_credits: max, spent_credits: 0 };
          const text = started.estimate > hardCap
            ? `Nothing spent. The estimate is ${started.estimate} credits, which is above this server's limit of ${hardCap} per video. Shorten the input or use a smaller preset.`
            : `Nothing spent. The estimate is ${started.estimate} credits, above the ${max} limit${args.max_credits === undefined ? ' that applies when max_credits is not given' : ''}. ` +
              `Tell the user the price and, if they agree, call cast_make_video again with max_credits ${started.estimate}.`;
          return ok(text, data);
        }
        const { job, data: startData } = started;
        const requestedMs = Math.min(Math.max(args.wait_seconds === undefined ? nextWait : Number(args.wait_seconds) || 0, 0), maxWait) * 1000;
        // quoting and (for prompt jobs) writing the script already used part of the call's time budget
        const waitMs = remainingWaitMs(calledAt, requestedMs);
        const split = startData.script_credits ? ` (${startData.script_credits} for the script, ${startData.render_credits} for the render)` : '';
        const spent = `Spent ${startData.spent_credits} credits${split}${startData.balance_credits !== undefined ? `, ${startData.balance_credits} left` : ''}.`;
        let finalJob;
        let data;
        try {
          finalJob = await waitForJob(job.jobId, waitMs, ctx);
          data = { ...startData, ...(await jobData(job.jobId, finalJob)) };
        } catch (error) {
          // The job exists and credits are spent: never lose the job id because a status check failed.
          return ok(`Started ${job.jobId} and ${spent} Checking its status failed (${errorText(error, config.key)}), but the render continues. ` +
            `Call cast_get_job with job_id "${job.jobId}" to get the result.`, { ...startData, status: job.status || 'queued', status_check_failed: true });
        }
        let text;
        if (finalJob.status === 'succeeded') {
          if (data.download_url) {
            text = `Done. ${spent} Download link for the video (valid ${Math.round(data.download_expires_in_seconds / 60)} minutes): ${data.download_url}`;
          } else {
            try {
              const saved = await downloadArtifact(job.jobId, 'video');
              data.saved_path = saved.path;
              data.sha256 = saved.sha256;
              text = `Done. ${spent} Saved the video to ${saved.path} (${saved.bytes} bytes, SHA-256 verified).`;
            } catch (error) {
              text = `Done. ${spent} The video is ready but saving it failed (${errorText(error, config.key)}). Call cast_download_artifact with job_id "${job.jobId}" to retry.`;
            }
          }
        } else if (TERMINAL.has(finalJob.status)) {
          text = `${job.jobId} ${finalJob.status}. ${spent}${failureText(data)}`;
        } else {
          text = `Started ${job.jobId}; still rendering (${finalJob.status}). ${spent} Call cast_get_job with job_id "${job.jobId}" and wait_seconds ${nextWait} to keep waiting; it returns the download link when finished.`;
        }
        return ok(text, data);
      },
    },
    {
      name: 'cast_get_job',
      title: 'Check a video job',
      description: 'Returns the status of a video job; with wait_seconds it waits up to that long for the job to finish. A finished job includes its artifact list (video, captions, thumbnail, metadata) and, on the hosted server, a download link for the video. Free.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'A job id like cast_job_0123abcd...' },
          wait_seconds: { type: 'integer', minimum: 0, maximum: maxWait, description: `Wait up to this long (max ${maxWait}s) for the job to finish. Default 0.` },
        },
        required: ['job_id'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler(args, ctx) {
        const calledAt = Date.now();
        if (!JOB_ID.test(args.job_id || '')) throw fail('job_id must look like cast_job_ followed by hex characters');
        const waitMs = remainingWaitMs(calledAt, Math.min(Math.max(Number(args.wait_seconds) || 0, 0), maxWait) * 1000);
        const job = await waitForJob(args.job_id, waitMs, ctx);
        const data = await jobData(args.job_id, job);
        let text = `${args.job_id}: ${job.status}.`;
        if (job.status === 'succeeded') {
          text += data.download_url
            ? ` Download link for the video (valid ${Math.round(data.download_expires_in_seconds / 60)} minutes): ${data.download_url}`
            : ' Call cast_download_artifact to save the video (artifact_id "video") to disk.';
        } else if (!TERMINAL.has(job.status)) text += ` Still working. Call again with wait_seconds ${nextWait}.`;
        else text += failureText(data);
        return ok(text, data);
      },
    },
    {
      name: 'cast_download_artifact',
      title: 'Save a finished file',
      description: `Download a finished job's file (video, captions, thumbnail, metadata) to this machine, into ${downloadDir}. Checks the SHA-256. Returns the saved path. Artifacts expire after about a week. Free.`,
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'A job id like cast_job_0123abcd...' },
          artifact_id: { type: 'string', description: 'Which file: video (default), captions, thumbnail, metadata, social_copy, source_transcript or manifest.' },
        },
        required: ['job_id'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      async handler(args) {
        if (!JOB_ID.test(args.job_id || '')) throw fail('job_id must look like cast_job_ followed by hex characters');
        const artifactId = args.artifact_id || 'video';
        if (!ARTIFACT_ID.test(artifactId)) throw fail('artifact_id must be lowercase letters, digits or underscores');
        const data = await downloadArtifact(args.job_id, artifactId);
        return ok(`Saved ${artifactId} to ${data.path} (${data.bytes} bytes, SHA-256 verified).`, data);
      },
    },
    ...(hosted && hosted.uploads ? createUploadTools({ hosted, ok, fail, musicMaxSeconds: MUSIC_MAX_SECONDS }) : []),
    ...(hosted ? [{
      name: 'cast_get_download_link',
      title: 'Get a download link',
      description: 'Returns a temporary download link (valid 15 minutes) for a finished job\'s file: video (default), captions, thumbnail, metadata, social_copy, source_transcript or manifest. The link works in a browser without signing in. Free.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'A job id like cast_job_0123abcd...' },
          artifact_id: { type: 'string', description: 'Which file. Default video.' },
        },
        required: ['job_id'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async handler(args) {
        if (!JOB_ID.test(args.job_id || '')) throw fail('job_id must look like cast_job_ followed by hex characters');
        const artifactId = args.artifact_id || 'video';
        if (!ARTIFACT_ID.test(artifactId)) throw fail('artifact_id must be lowercase letters, digits or underscores');
        const list = await client.json(`/api/cast/jobs/${args.job_id}/artifacts`, { auth: true });
        const artifacts = list.artifacts || list;
        const meta = artifacts.find((a) => a.artifactId === artifactId);
        if (!meta) throw fail(`No artifact "${artifactId}" on this job. Available: ${artifacts.map((a) => a.artifactId).join(', ') || 'none (is the job finished?)'}`);
        const link = hosted.makeDownloadLink(args.job_id, artifactId, meta);
        const data = { url: link.url, expires_in_seconds: link.expiresInSeconds, artifact_id: artifactId, type: meta.type, bytes: meta.bytes };
        return ok(`Download link (valid ${Math.round(link.expiresInSeconds / 60)} minutes): ${link.url}`, data);
      },
    }] : []),
  ];

  return hosted ? tools.filter((t) => t.name !== 'cast_download_artifact') : tools;
}

function errorText(error, key) {
  if (error instanceof CastApiError || error.userFacing) {
    let message = redact(error.message, key);
    if (error.status === 401 || error.code === 'KEY_NOT_FOUND') {
      message += ` Check CAST_CREDIT_KEY, or get a key at ${ACCOUNT_URL}`;
    }
    if (error.status === 402 || /insufficient/i.test(error.message)) {
      message += ` Buy credits at ${ACCOUNT_URL}`;
    }
    return message;
  }
  return `Unexpected error: ${redact(error && error.message || error, key)}`;
}

module.exports = { createTools, errorText, buildQuote, buildSubmit, idempotencyKey, SUBTITLE_STYLES, PRESETS };
