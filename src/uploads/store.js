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
const { sniffAudio, probeDuration } = require('./sniff');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const UPLOAD_ID_RE = /^cast_upload_[0-9a-f]{16}$/;
const MB = 1024 * 1024;

class UploadError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
    this.userFacing = true;
  }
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
      byToken.set(rec.tokenHash, rec.id);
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
    if (state === 'pending' && rec.lastError) state = 'rejected';
    if ((rec.state === 'pending') && rec.expiresAt <= t) state = 'expired';
    return state;
  };

  function request({ ownerHash, filename, sizeBytes, purpose }) {
    if (!ownerHash) throw new UploadError(401, 'UNAUTHORIZED', 'A signed-in Cast connection is required');
    const t = now();
    let open = 0;
    let today = 0;
    for (const rec of records.values()) {
      if (rec.ownerHash !== ownerHash) continue;
      if (rec.createdAt > t - 24 * 60 * 60 * 1000) today += 1;
      if ((rec.state === 'pending' || rec.state === 'uploading') && rec.expiresAt > t) open += 1;
    }
    if (open >= openLimit) throw new UploadError(429, 'TOO_MANY_OPEN', `You already have ${openLimit} upload links open. Use one of them or wait for them to expire (30 minutes).`);
    if (today >= dailyLimit) throw new UploadError(429, 'DAILY_LIMIT', `Daily limit of ${dailyLimit} upload links reached. Try again tomorrow.`);
    let declared = null;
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
    return { state: view(rec), fileName: rec.fileName, maxBytes, expiresAt: rec.expiresAt, lastError: rec.lastError || undefined };
  }

  function describeForOwner(uploadId, ownerHash) {
    const rec = records.get(String(uploadId || ''));
    if (!rec || rec.ownerHash !== ownerHash) return null;
    const out = { uploadId: rec.id, state: view(rec), fileName: rec.fileName, expiresAt: rec.expiresAt };
    if (rec.lastError && out.state !== 'ready') out.reason = rec.lastError;
    if (rec.file) Object.assign(out, { bytes: rec.file.bytes, contentType: rec.file.contentType, durationSeconds: rec.file.durationSeconds, probed: rec.file.probed });
    return out;
  }

  // Used when a job references the upload: must exist, be the caller's own, and be finished.
  function resolveReady(uploadId, ownerHash) {
    const rec = records.get(String(uploadId || ''));
    // one message for "not yours" and "does not exist", so ids cannot be probed
    if (!rec || rec.ownerHash !== ownerHash) throw new UploadError(404, 'UPLOAD_NOT_OWNED', 'That upload_id does not exist for this Cast account. Request a new one with cast_request_upload.');
    if (rec.state !== 'ready' || !rec.file) {
      const state = view(rec);
      if (state === 'expired') throw new UploadError(410, 'UPLOAD_EXPIRED', 'That upload link expired before a file arrived. Request a new one.');
      throw new UploadError(409, 'UPLOAD_NOT_READY', 'The file has not been uploaded yet. Ask the user to open the upload link and drop their file, then check cast_get_upload.');
    }
    if (!fs.existsSync(rec.file.path)) throw new UploadError(410, 'UPLOAD_GONE', 'That upload has been deleted (uploads are kept for 24 hours). Request a new one.');
    return { uploadId: rec.id, sizeBytes: rec.file.bytes, durationSeconds: rec.file.durationSeconds, contentType: rec.file.contentType };
  }

  // Stream a request body into an upload. Throws UploadError; on a rejected file the request stays open.
  async function receive(token, readable, headers = {}) {
    const rec = byTokenRecord(token);
    if (!rec) throw new UploadError(404, 'NOT_FOUND', 'This upload link is not valid.');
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
        byToken.delete(rec.tokenHash);
        records.delete(rec.id);
      }
    }
  }

  const timer = setInterval(sweep, 10 * 60 * 1000);
  if (timer.unref) timer.unref();
  sweep();

  return { request, describeToken, describeForOwner, resolveReady, receive, sweep, stop: () => clearInterval(timer), limits: { maxBytes, ttlMs, openLimit, dailyLimit } };
}

module.exports = { createUploadStore, UploadError, UPLOAD_ID_RE, TOKEN_RE, sha256 };
