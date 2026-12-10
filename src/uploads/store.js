'use strict';

// Upload requests for the hosted MCP. An agent asks for an upload link (request), the user drops a
// file on the link's page (receive), and the agent then uses the upload id in a video job.
//
//   - the token in the link is 32 random bytes; only its SHA-256 is stored
//   - a request belongs to one credit key (ownerHash); only that key can use the resulting upload
//   - a request accepts one successful upload; a rejected file leaves it open until it expires
//   - on success a manifest `<uploadId>.json` is written in the upload dir in the shape the worker
//     already reads (path, fileName, contentType, sizeBytes), so jobs need no special handling
//
// State is one small JSON file per request under <uploadDir>/requests, loaded at start.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { sniffAudio, probeDuration, sniffVideo, probeVideo } = require('./sniff');
const { makeProxy } = require('./transcode');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const UPLOAD_ID_RE = /^cast_upload_[0-9a-f]{16}$/;
const MB = 1024 * 1024;
// The id the upload store, the MCP tools and the web UI all use to say who owns an upload.
const ownerHashForKey = (key) => sha256(`cast-upload-owner:${key}`);

class UploadError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
    this.userFacing = true;
  }
}

// A clip label is plain text, at most 60 characters, no control characters.
function cleanLabel(text) {
  return String(text === undefined || text === null ? '' : text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function cleanFileName(name) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').trim().slice(0, 100);
  return base || 'audio';
}

function createUploadStore({
  dir,
  now = Date.now,
  maxBytes = 80 * MB,
  ttlMs = 30 * 60 * 1000,
  retentionMs = 24 * 60 * 60 * 1000,
  recordTtlMs = 48 * 60 * 60 * 1000,
  openLimit = 5,
  dailyLimit = 10,
  uploadDeadlineMs = 10 * 60 * 1000,
  probe = probeDuration,
  footageMaxBytes = 150 * MB,
  footageTotalBytes = 400 * MB,
  footageMaxFiles = 10,
  footageMaxSeconds = 60,
  probeFootage = probeVideo,
  proxyFootage = makeProxy,
  transcodeSlots = 2,
} = {}) {
  if (!dir) throw new Error('upload store needs a directory');
  const requestsDir = path.join(dir, 'requests');
  fs.mkdirSync(requestsDir, { recursive: true, mode: 0o700 });

  const records = new Map(); // uploadId -> record
  const byToken = new Map(); // tokenHash -> uploadId

  for (const name of fs.readdirSync(requestsDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(requestsDir, name), 'utf8'));
      if (!UPLOAD_ID_RE.test(rec.id)) continue;
      // an upload that was in flight when the process stopped can be retried
      if (rec.state === 'uploading') rec.state = 'pending';
      records.set(rec.id, rec);
      if (rec.tokenHash) byToken.set(rec.tokenHash, rec.id);
    } catch (_error) { /* ignore a corrupt record */ }
  }

  function persist(rec) {
    const file = path.join(requestsDir, `${rec.id}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  const view = (rec) => {
    const t = now();
    let state = rec.state;
    if (state === 'pending' && rec.lastError && rec.purpose !== 'footage') state = 'rejected';
    if ((rec.state === 'pending') && rec.expiresAt <= t) state = 'expired';
    return state;
  };

  function request({ ownerHash, filename, sizeBytes, purpose, orientation }) {
    if (!ownerHash) throw new UploadError(401, 'UNAUTHORIZED', 'A signed-in Cast connection is required');
    const t = now();
    let open = 0;
    let today = 0;
    for (const rec of records.values()) {
      if (rec.ownerHash !== ownerHash || rec.parent) continue;
      if (rec.createdAt > t - 24 * 60 * 60 * 1000) today += 1;
      if ((rec.state === 'pending' || rec.state === 'uploading') && rec.expiresAt > t) open += 1;
    }
    if (open >= openLimit) throw new UploadError(429, 'TOO_MANY_OPEN', `You already have ${openLimit} upload links open. Use one of them or wait for them to expire (30 minutes).`);
    if (today >= dailyLimit) throw new UploadError(429, 'DAILY_LIMIT', `Daily limit of ${dailyLimit} upload links reached. Try again tomorrow.`);
    let declared = null;
    if (purpose === 'footage') {
      // one link takes several clips; sizes are limited per file and in total, not announced up front
      const rec = {
        id: `cast_upload_${crypto.randomBytes(8).toString('hex')}`,
        tokenHash: null,
        ownerHash,
        fileName: 'clips',
        purpose: 'footage',
        orientation: orientation === 'landscape' ? 'landscape' : 'portrait',
        createdAt: t,
        expiresAt: t + ttlMs,
        state: 'pending',
        lastError: '',
        file: null,
        clips: [],
        footageBytes: 0,
      };
      const token = crypto.randomBytes(32).toString('base64url');
      rec.tokenHash = sha256(token);
      records.set(rec.id, rec);
      byToken.set(rec.tokenHash, rec.id);
      persist(rec);
      return { uploadId: rec.id, token, expiresAt: rec.expiresAt, maxBytes: footageMaxBytes, fileName: rec.fileName, kind: 'footage', orientation: rec.orientation, maxFiles: footageMaxFiles, totalBytes: footageTotalBytes, maxSeconds: footageMaxSeconds };
    }
    if (sizeBytes !== undefined && sizeBytes !== null) {
      if (!Number.isInteger(sizeBytes) || sizeBytes < 1) throw new UploadError(400, 'BAD_SIZE', 'size_bytes must be a positive whole number');
      if (sizeBytes > maxBytes) throw new UploadError(413, 'TOO_LARGE', `That file is ${Math.ceil(sizeBytes / MB)} MB; the limit is ${Math.floor(maxBytes / MB)} MB.`);
      declared = sizeBytes;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const rec = {
      id: `cast_upload_${crypto.randomBytes(8).toString('hex')}`,
      tokenHash: sha256(token),
      ownerHash,
      fileName: cleanFileName(filename),
      declaredBytes: declared,
      purpose: purpose === 'transcript_audio' ? 'transcript_audio' : 'music_video',
      createdAt: t,
      expiresAt: t + ttlMs,
      state: 'pending',
      lastError: '',
      file: null,
    };
    records.set(rec.id, rec);
    byToken.set(rec.tokenHash, rec.id);
    persist(rec);
    return { uploadId: rec.id, token, expiresAt: rec.expiresAt, maxBytes, fileName: rec.fileName };
  }

  function byTokenRecord(token) {
    if (!TOKEN_RE.test(String(token || ''))) return null;
    const id = byToken.get(sha256(token));
    return id ? records.get(id) || null : null;
  }

  // What the upload page may know. Nothing about the owner.
  function describeToken(token) {
    const rec = byTokenRecord(token);
    if (!rec) return null;
    if (rec.purpose === 'footage') {
      const left = footageLeft(rec);
      return {
        state: left.files === 0 || left.bytes <= 0 ? (view(rec) === 'expired' ? 'expired' : 'full') : view(rec),
        kind: 'footage',
        fileName: rec.fileName,
        orientation: rec.orientation,
        maxBytes: footageMaxBytes,
        maxFiles: footageMaxFiles,
        remainingFiles: left.files,
        remainingBytes: Math.max(0, left.bytes),
        maxSeconds: footageMaxSeconds,
        expiresAt: rec.expiresAt,
        clips: clipsOf(rec).map((c) => ({ uploadId: c.id, label: c.label, durationSeconds: c.file && c.file.durationSeconds })),
        lastError: rec.lastError || undefined,
      };
    }
    return { state: view(rec), fileName: rec.fileName, maxBytes, expiresAt: rec.expiresAt, lastError: rec.lastError || undefined };
  }

  const clipsOf = (rec) => (rec.clips || []).map((id) => records.get(id)).filter((c) => c && c.state === 'ready' && c.file);
  const footageLeft = (rec) => ({ files: Math.max(0, footageMaxFiles - (rec.clips || []).length), bytes: footageTotalBytes - (rec.footageBytes || 0) });

  function describeForOwner(uploadId, ownerHash) {
    const rec = records.get(String(uploadId || ''));
    if (!rec || rec.ownerHash !== ownerHash) return null;
    if (rec.purpose === 'footage' && !rec.kind) {
      const left = footageLeft(rec);
      const clips = clipsOf(rec).map((c) => ({ uploadId: c.id, label: c.label, durationSeconds: c.file.durationSeconds, bytes: c.file.bytes, width: c.file.width, height: c.file.height }));
      return { uploadId: rec.id, kind: 'footage', state: view(rec), fileName: rec.fileName, expiresAt: rec.expiresAt, clips, remainingFiles: left.files, maxFiles: footageMaxFiles, orientation: rec.orientation, maxSeconds: footageMaxSeconds };
    }
    const out = { uploadId: rec.id, state: view(rec), fileName: rec.fileName, expiresAt: rec.expiresAt };
    if (rec.kind === 'footage') out.kind = 'footage';
    if (rec.label) out.label = rec.label;
    if (rec.lastError && out.state !== 'ready') out.reason = rec.lastError;
    if (rec.file) Object.assign(out, { bytes: rec.file.bytes, contentType: rec.file.contentType, durationSeconds: rec.file.durationSeconds, probed: rec.file.probed });
    if (rec.file && rec.file.width) Object.assign(out, { width: rec.file.width, height: rec.file.height });
    return out;
  }

  // Used when a job references the upload: must exist, be the caller's own, and be finished.
  function resolveReady(uploadId, ownerHash, { footage = false } = {}) {
    const rec = records.get(String(uploadId || ''));
    // one message for "not yours" and "does not exist", so ids cannot be probed
    if (!rec || rec.ownerHash !== ownerHash) throw new UploadError(404, 'UPLOAD_NOT_OWNED', 'That upload_id does not exist for this Cast account. Request a new one with cast_request_upload.');
    if (rec.purpose === 'footage' && !rec.kind) throw new UploadError(409, 'UPLOAD_IS_LINK', 'That id is an upload link for several clips, not a clip. Use the clip upload_ids that cast_get_upload lists.');
    if (footage && rec.kind !== 'footage') throw new UploadError(409, 'NOT_A_CLIP', 'That upload is not a video clip. Clips come from an upload link requested for footage.');
    if (!footage && rec.kind === 'footage') throw new UploadError(409, 'IS_A_CLIP', 'That upload is a video clip, not an audio file. Pass it in clips instead.');
    if (rec.state !== 'ready' || !rec.file) {
      const state = view(rec);
      if (state === 'expired') throw new UploadError(410, 'UPLOAD_EXPIRED', 'That upload link expired before a file arrived. Request a new one.');
      throw new UploadError(409, 'UPLOAD_NOT_READY', 'The file has not been uploaded yet. Ask the user to open the upload link and drop their file, then check cast_get_upload.');
    }
    if (!fs.existsSync(rec.file.path)) throw new UploadError(410, 'UPLOAD_GONE', 'That upload has been deleted (uploads are kept for 24 hours). Request a new one.');
    return { uploadId: rec.id, sizeBytes: rec.file.bytes, durationSeconds: rec.file.durationSeconds, contentType: rec.file.contentType, kind: rec.kind || 'audio', label: rec.label, width: rec.file.width, height: rec.file.height };
  }

  // Stream a request body into an upload. Throws UploadError; on a rejected file the request stays open.
  async function receive(token, readable, headers = {}, opts = {}) {
    const rec = byTokenRecord(token);
    if (!rec) throw new UploadError(404, 'NOT_FOUND', 'This upload link is not valid.');
    if (rec.purpose === 'footage') return receiveFootage(rec, readable, headers, opts);
    const t = now();
    if (rec.state === 'ready') throw new UploadError(409, 'ALREADY_UPLOADED', 'A file was already uploaded with this link.');
    if (rec.state === 'uploading') throw new UploadError(409, 'IN_PROGRESS', 'An upload is already in progress for this link.');
    if (rec.expiresAt <= t) throw new UploadError(410, 'EXPIRED', 'This upload link has expired. Ask your assistant for a new one.');
    const declaredLength = headers['content-length'] === undefined ? null : Number(headers['content-length']);
    const limit = rec.declaredBytes ? Math.min(maxBytes, Math.ceil(rec.declaredBytes * 1.01) + 1024) : maxBytes;
    if (declaredLength !== null && (!Number.isFinite(declaredLength) || declaredLength < 0)) throw new UploadError(400, 'BAD_LENGTH', 'Invalid Content-Length.');
    if (declaredLength !== null && declaredLength > limit) throw new UploadError(413, 'TOO_LARGE', `That file is too large (limit ${Math.floor(maxBytes / MB)} MB${rec.declaredBytes ? ', and larger than the size you announced' : ''}).`);

    rec.state = 'uploading'; // synchronous: the next request for this token sees it
    const partPath = path.join(dir, `${rec.id}.part`);
    let bytes = 0;
    let head = Buffer.alloc(0);
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        if (bytes > limit) return cb(new UploadError(413, 'TOO_LARGE', `That file is too large (limit ${Math.floor(maxBytes / MB)} MB).`));
        if (head.length < 64) head = Buffer.concat([head, chunk]).subarray(0, 64);
        return cb(null, chunk);
      },
    });
    const reject = (error) => {
      try { fs.rmSync(partPath, { force: true }); } catch (_e) { /* best effort */ }
      rec.state = 'pending';
      if (error instanceof UploadError) rec.lastError = error.message;
      try { persist(rec); } catch (_e) { /* best effort */ }
      return error;
    };
    try {
      await pipeline(readable, counter, fs.createWriteStream(partPath, { mode: 0o600 }), { signal: AbortSignal.timeout(uploadDeadlineMs) });
    } catch (error) {
      if (error instanceof UploadError) throw reject(error);
      throw reject(new UploadError(400, 'UPLOAD_ABORTED', 'The upload was interrupted. Try again.'));
    }
    if (bytes === 0) throw reject(new UploadError(400, 'EMPTY', 'The file was empty.'));
    const type = sniffAudio(head);
    if (!type) throw reject(new UploadError(415, 'UNSUPPORTED_TYPE', 'That does not look like an audio file Cast can use. Use mp3, m4a, wav, aac, ogg, flac or mp4.'));
    const finalPath = path.join(dir, `${rec.id}${type.ext}`);
    fs.renameSync(partPath, finalPath);
    const probed = await probe(finalPath);
    if (!probed.ok) {
      fs.rmSync(finalPath, { force: true });
      throw reject(new UploadError(422, 'UNREADABLE', 'Cast could not read that file as audio. It may be corrupt or not really an audio file.'));
    }
    const manifest = {
      uploadId: rec.id,
      fileName: `${rec.id}${type.ext}`,
      contentType: type.contentType,
      sizeBytes: bytes,
      path: finalPath,
      createdAt: new Date(t).toISOString(),
      ownerHash: rec.ownerHash,
      source: 'hosted-upload-link',
    };
    fs.writeFileSync(path.join(dir, `${rec.id}.json`), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    rec.state = 'ready';
    rec.lastError = '';
    rec.readyAt = now();
    rec.file = { path: finalPath, bytes, contentType: type.contentType, durationSeconds: probed.durationSeconds, probed: probed.probed };
    persist(rec);
    return { uploadId: rec.id, bytes, contentType: type.contentType, durationSeconds: probed.durationSeconds };
  }

  let transcoding = 0;

  // One clip into a footage link. The link stays open for more clips (up to the file and total limits) until it
  // expires. A rejected clip changes nothing. On success the clip becomes its own upload id with a proxy file.
  async function receiveFootage(rec, readable, headers, opts) {
    const t = now();
    if (rec.expiresAt <= t) throw new UploadError(410, 'EXPIRED', 'This upload link has expired. Start again to get a new one.');
    if (rec.busy) throw new UploadError(409, 'IN_PROGRESS', 'A clip is still being processed. Wait for it to finish.');
    const left = footageLeft(rec);
    if (left.files <= 0) throw new UploadError(409, 'TOO_MANY_FILES', `This link already has ${footageMaxFiles} clips, which is the most it takes.`);
    if (left.bytes <= 0) throw new UploadError(413, 'TOTAL_TOO_LARGE', `The clips on this link already add up to ${Math.floor(footageTotalBytes / MB)} MB, which is the most it takes.`);
    if (transcoding >= transcodeSlots) throw new UploadError(429, 'BUSY', 'Cast is processing other clips right now. Try again in a minute.');
    const limit = Math.min(footageMaxBytes, left.bytes);
    const declaredLength = headers['content-length'] === undefined ? null : Number(headers['content-length']);
    if (declaredLength !== null && (!Number.isFinite(declaredLength) || declaredLength < 0)) throw new UploadError(400, 'BAD_LENGTH', 'Invalid Content-Length.');
    const tooLarge = () => new UploadError(413, 'TOO_LARGE', limit < footageMaxBytes
      ? `That clip does not fit: only ${Math.floor(limit / MB)} MB are left on this link (${Math.floor(footageTotalBytes / MB)} MB in total).`
      : `That clip is too large (limit ${Math.floor(footageMaxBytes / MB)} MB per clip).`);
    if (declaredLength !== null && declaredLength > limit) throw tooLarge();

    const label = cleanLabel(opts.label) || `Clip ${(rec.clips || []).length + 1}`;
    const clipId = `cast_upload_${crypto.randomBytes(8).toString('hex')}`;
    const partPath = path.join(dir, `${clipId}.part`);
    let srcPath = '';
    let proxyPath = '';
    let bytes = 0;
    let head = Buffer.alloc(0);
    rec.busy = true;
    transcoding += 1;
    const cleanup = () => { for (const f of [partPath, srcPath, proxyPath]) if (f) { try { fs.rmSync(f, { force: true }); } catch (_e) { /* best effort */ } } };
    const reject = (error) => {
      cleanup();
      if (error instanceof UploadError) rec.lastError = error.message;
      try { persist(rec); } catch (_e) { /* best effort */ }
      return error;
    };
    try {
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          bytes += chunk.length;
          if (bytes > limit) return cb(tooLarge());
          if (head.length < 64) head = Buffer.concat([head, chunk]).subarray(0, 64);
          return cb(null, chunk);
        },
      });
      try {
        await pipeline(readable, counter, fs.createWriteStream(partPath, { mode: 0o600 }), { signal: AbortSignal.timeout(uploadDeadlineMs) });
      } catch (error) {
        if (error instanceof UploadError) throw reject(error);
        throw reject(new UploadError(400, 'UPLOAD_ABORTED', 'The upload was interrupted. Try again.'));
      }
      if (bytes === 0) throw reject(new UploadError(400, 'EMPTY', 'The file was empty.'));
      const type = sniffVideo(head);
      if (!type) throw reject(new UploadError(415, 'UNSUPPORTED_TYPE', 'That does not look like a video Cast can use. Use an mp4, mov or webm clip.'));
      srcPath = path.join(dir, `${clipId}.src${type.ext}`);
      fs.renameSync(partPath, srcPath);
      const probed = await probeFootage(srcPath, { maxSeconds: footageMaxSeconds });
      if (!probed.ok) throw reject(new UploadError(422, 'UNREADABLE', probed.reason || 'Cast could not read that clip.'));
      proxyPath = path.join(dir, `${clipId}.mp4`);
      const made = await proxyFootage({ input: srcPath, output: proxyPath, orientation: rec.orientation, maxSeconds: footageMaxSeconds });
      if (!made.ok) throw reject(new UploadError(made.missing ? 503 : 422, made.missing ? 'UNAVAILABLE' : 'UNREADABLE', made.reason || 'Cast could not convert that clip.'));
      fs.rmSync(srcPath, { force: true }); // the original is not kept
      srcPath = '';
      const size = rec.orientation === 'landscape' ? [1920, 1080] : [1080, 1920];
      const readyAt = now();
      const clip = {
        id: clipId,
        parent: rec.id,
        ownerHash: rec.ownerHash,
        purpose: 'footage',
        kind: 'footage',
        label,
        fileName: `${clipId}.mp4`,
        createdAt: t,
        readyAt,
        expiresAt: rec.expiresAt,
        state: 'ready',
        lastError: '',
        file: { path: proxyPath, bytes: made.bytes, contentType: 'video/mp4', durationSeconds: probed.durationSeconds, probed: !!probed.probed, width: size[0], height: size[1] },
      };
      const manifest = {
        uploadId: clipId,
        kind: 'footage',
        fileName: clip.fileName,
        contentType: 'video/mp4',
        sizeBytes: made.bytes,
        path: proxyPath,
        label,
        durationSeconds: probed.durationSeconds,
        bytes: made.bytes,
        width: size[0],
        height: size[1],
        createdAt: new Date(t).toISOString(),
        ownerHash: rec.ownerHash,
        source: 'hosted-footage-link',
      };
      fs.writeFileSync(path.join(dir, `${clipId}.json`), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      records.set(clipId, clip);
      persist(clip);
      rec.clips.push(clipId);
      rec.footageBytes = (rec.footageBytes || 0) + bytes;
      rec.lastError = '';
      persist(rec);
      const after = footageLeft(rec);
      return { uploadId: clipId, bytes: made.bytes, durationSeconds: probed.durationSeconds, width: size[0], height: size[1], label, clipCount: rec.clips.length, remainingFiles: after.files };
    } finally {
      rec.busy = false;
      transcoding -= 1;
    }
  }

  // Delete uploaded files 24 hours after they arrived (jobs read them within minutes; the delay
  // leaves room for a revision), and request records after 48 hours.
  function sweep() {
    const t = now();
    for (const rec of [...records.values()]) {
      if (rec.state === 'ready' && rec.file && rec.readyAt + retentionMs <= t) {
        fs.rmSync(rec.file.path, { force: true });
        fs.rmSync(path.join(dir, `${rec.id}.json`), { force: true });
        rec.state = 'gone';
        rec.file = null;
        persist(rec);
      }
      if (rec.createdAt + recordTtlMs <= t && rec.state !== 'uploading') {
        if (rec.file) { fs.rmSync(rec.file.path, { force: true }); fs.rmSync(path.join(dir, `${rec.id}.json`), { force: true }); }
        fs.rmSync(path.join(requestsDir, `${rec.id}.json`), { force: true });
        if (rec.tokenHash) byToken.delete(rec.tokenHash);
        records.delete(rec.id);
      }
    }
  }

  const timer = setInterval(sweep, 10 * 60 * 1000);
  if (timer.unref) timer.unref();
  sweep();

  return { request, describeToken, describeForOwner, resolveReady, receive, sweep, stop: () => clearInterval(timer), limits: { maxBytes, ttlMs, openLimit, dailyLimit, footage: { maxBytes: footageMaxBytes, totalBytes: footageTotalBytes, maxFiles: footageMaxFiles, maxSeconds: footageMaxSeconds } } };
}

module.exports = { createUploadStore, UploadError, UPLOAD_ID_RE, TOKEN_RE, sha256, ownerHashForKey, cleanLabel };
