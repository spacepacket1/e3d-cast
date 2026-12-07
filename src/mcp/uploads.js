'use strict';

// Hosted-only MCP tools for getting a user's own audio file into Cast without a public URL, plus the
// adapter that connects the upload store to one caller (one credit key).
//
//   cast_request_upload  -> a one-time link the user opens to drop their file
//   cast_get_upload      -> has the file arrived?
//   then cast_quote / cast_create_video with kind "upload" and upload_id

const { sha256, UploadError } = require('../uploads/store');

// store + one caller -> the object the tools use as `hosted.uploads`
function forCaller({ store, key, baseUrl }) {
  const ownerHash = sha256(`cast-upload-owner:${key}`);
  const asUserError = (error) => {
    if (error instanceof UploadError) return Object.assign(new Error(error.message), { userFacing: true });
    return error;
  };
  return {
    request({ filename, sizeBytes, purpose }) {
      try {
        const out = store.request({ ownerHash, filename, sizeBytes, purpose });
        return { ...out, url: `${baseUrl.replace(/\/+$/, '')}/u/${out.token}`, expiresInSeconds: Math.round(store.limits.ttlMs / 1000) };
      } catch (error) { throw asUserError(error); }
    },
    status(uploadId) { return store.describeForOwner(uploadId, ownerHash); },
    resolve(uploadId) {
      try { return store.resolveReady(uploadId, ownerHash); } catch (error) { throw asUserError(error); }
    },
    maxBytes: store.limits.maxBytes,
  };
}

function createUploadTools({ hosted, ok, fail, musicMaxSeconds = 60 }) {
  const uploads = hosted.uploads;
  const maxMb = Math.floor(uploads.maxBytes / 1048576);
  return [
    {
      name: 'cast_request_upload',
      description: `Get a one-time link where the user can upload their own audio file (mp3, m4a, wav, aac, ogg, flac or mp4, up to ${maxMb} MB) for a Cast video, because you cannot read files from the user's computer or chat attachments. Show the link to the user and ask them to open it, drop the file, and tell you when it says done. Then call cast_get_upload, and use the upload_id with kind "upload" in cast_quote and cast_create_video. For a music video (preset music_space) the track must be ${musicMaxSeconds} seconds or shorter for now, so tell the user that before they upload. The link works once, for 30 minutes. Spends nothing. If the user has a public https link to the audio instead, use kind "url" and skip this.`,
      inputSchema: {
        type: 'object',
        properties: {
          filename: { type: 'string', maxLength: 120, description: 'Optional. The file name the user mentioned, shown on the upload page so they pick the right file.' },
          size_bytes: { type: 'integer', minimum: 1, maximum: uploads.maxBytes, description: 'Optional. The file size if you know it. Uploads much larger than this are refused.' },
          purpose: { type: 'string', enum: ['music_video', 'transcript_audio'], description: 'Optional. What the audio is for. Default music_video.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async handler(args) {
        const link = uploads.request({ filename: args.filename, sizeBytes: args.size_bytes, purpose: args.purpose });
        const data = { upload_url: link.url, upload_id: link.uploadId, expires_in_seconds: link.expiresInSeconds, max_bytes: link.maxBytes };
        const text = `Ask the user to open this link and drop their audio file: ${link.url}\n` +
          `It works once and expires in ${Math.round(link.expiresInSeconds / 60)} minutes (limit ${maxMb} MB). ` +
          `When they say it is uploaded, call cast_get_upload with upload_id "${link.uploadId}", then use kind "upload" with that upload_id. Nothing was spent.`;
        return ok(text, data);
      },
    },
    {
      name: 'cast_get_upload',
      description: 'Check whether the user has uploaded their file through a link from cast_request_upload. Returns pending (not yet), ready (use it), rejected (the last file was not usable, with the reason; the link still works until it expires), expired, or gone. Free.',
      inputSchema: {
        type: 'object',
        properties: { upload_id: { type: 'string', description: 'The upload_id from cast_request_upload, like cast_upload_0123abcd...' } },
        required: ['upload_id'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async handler(args) {
        const info = uploads.status(String(args.upload_id || ''));
        if (!info) throw fail('That upload_id does not exist for this Cast account.');
        const data = { upload_id: info.uploadId, status: info.state, file_name: info.fileName };
        if (info.reason) data.reason = info.reason;
        if (info.bytes) { data.bytes = info.bytes; data.content_type = info.contentType; }
        if (info.durationSeconds) data.duration_seconds = info.durationSeconds;
        const next = {
          ready: 'Use kind "upload" with this upload_id in cast_quote and cast_create_video.',
          pending: 'Not uploaded yet. Ask the user to open the link and drop the file.',
          uploading: 'An upload is in progress. Check again in a few seconds.',
          rejected: `The last file was not usable: ${info.reason || 'unknown reason'}. The same link still works until it expires; ask the user to try another file.`,
          expired: 'The link expired. Call cast_request_upload for a new one.',
          gone: 'The file was deleted (uploads are kept 24 hours). Call cast_request_upload for a new one.',
        }[info.state] || '';
        const tooLongForMusic = info.state === 'ready' && Number(info.durationSeconds) > musicMaxSeconds;
        if (tooLongForMusic) data.too_long_for_music_video = true;
        const music = tooLongForMusic
          ? ` This track is ${Math.round(info.durationSeconds)} seconds, longer than the ${musicMaxSeconds} seconds a music video (music_space) accepts, so it cannot be used for one; ask the user for a shorter clip.`
          : '';
        return ok(`${info.uploadId}: ${info.state}. ${next}${music}`, data);
      },
    },
  ];
}

module.exports = { forCaller, createUploadTools };
