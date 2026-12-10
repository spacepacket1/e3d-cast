'use strict';

// Hosted-only MCP tools for getting a user's own audio file into Cast without a public URL, plus the
// adapter that connects the upload store to one caller (one credit key).
//
//   cast_request_upload  -> a one-time link the user opens to drop their file
//   cast_get_upload      -> has the file arrived?
//   then cast_quote / cast_create_video with kind "upload" and upload_id

const { ownerHashForKey, UploadError } = require('../uploads/store');

// store + one caller -> the object the tools use as `hosted.uploads`
function forCaller({ store, key, baseUrl }) {
  const ownerHash = ownerHashForKey(key);
  const asUserError = (error) => {
    if (error instanceof UploadError) return Object.assign(new Error(error.message), { userFacing: true });
    return error;
  };
  return {
    request({ filename, sizeBytes, purpose, orientation }) {
      try {
        const out = store.request({ ownerHash, filename, sizeBytes, purpose, orientation });
        return { ...out, url: `${baseUrl.replace(/\/+$/, '')}/u/${out.token}`, expiresInSeconds: Math.round(store.limits.ttlMs / 1000) };
      } catch (error) { throw asUserError(error); }
    },
    status(uploadId) { return store.describeForOwner(uploadId, ownerHash); },
    resolve(uploadId) {
      try { return store.resolveReady(uploadId, ownerHash); } catch (error) { throw asUserError(error); }
    },
    // a video clip from a footage link (the "my own clips" backdrop); must be this caller's own and ready
    resolveClip(uploadId) {
      try { return store.resolveReady(uploadId, ownerHash, { footage: true }); } catch (error) { throw asUserError(error); }
    },
    maxBytes: store.limits.maxBytes,
    footage: store.limits.footage,
  };
}

function createUploadTools({ hosted, ok, fail, musicMaxSeconds = 60 }) {
  const uploads = hosted.uploads;
  const maxMb = Math.floor(uploads.maxBytes / 1048576);
  const footage = uploads.footage || { maxFiles: 10, maxBytes: 150 * 1048576, totalBytes: 400 * 1048576, maxSeconds: 60 };
  return [
    {
      name: 'cast_request_upload',
      description: `Creates a one-time upload page where the user can send their own files for a Cast video, since the server cannot read chat attachments or the user's computer. Purpose music_video or transcript_audio: one audio file (mp3, m4a, wav, aac, ogg, flac or mp4, up to ${maxMb} MB); the link works once, for 30 minutes, and a music video (preset music_space) needs a track of ${musicMaxSeconds} seconds or less for now. Purpose footage: the user's own video clips for the backdrop (up to ${footage.maxFiles} clips of mp4, mov or webm, each up to ${Math.floor(footage.maxBytes / 1048576)} MB and ${footage.maxSeconds} seconds, ${Math.floor(footage.totalBytes / 1048576)} MB in total), each with a short label; clips are converted and the originals are not kept. Returns the page link and an upload_id. Spends nothing. A public https link to audio works as kind "url" without this tool.`,
      inputSchema: {
        type: 'object',
        properties: {
          filename: { type: 'string', maxLength: 120, description: 'Optional. The file name the user mentioned, shown on the upload page so they pick the right file.' },
          size_bytes: { type: 'integer', minimum: 1, maximum: uploads.maxBytes, description: 'Optional. The file size if you know it. Uploads much larger than this are refused.' },
          purpose: { type: 'string', enum: ['music_video', 'transcript_audio', 'footage'], description: 'Optional. What the upload is for: audio for a music video (default) or for a captioned video, or footage: the user\'s own video clips for the backdrop.' },
          orientation: { type: 'string', enum: ['portrait', 'landscape'], description: 'Only for purpose footage: the frame the clips are prepared for. portrait (default) suits presets short and transcript_short, landscape suits youtube.' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async handler(args) {
        if (args.purpose === 'footage') {
          const clipLink = uploads.request({ purpose: 'footage', orientation: args.orientation });
          const fdata = { upload_url: clipLink.url, upload_id: clipLink.uploadId, expires_in_seconds: clipLink.expiresInSeconds, kind: 'footage', orientation: clipLink.orientation, max_files: clipLink.maxFiles, max_bytes_per_file: clipLink.maxBytes, max_total_bytes: clipLink.totalBytes, max_clip_seconds: clipLink.maxSeconds };
          const ftext = `Ask the user to open this link and add their video clips with a short label for each (up to ${clipLink.maxFiles} clips, each up to ${clipLink.maxSeconds} seconds and ${Math.floor(clipLink.maxBytes / 1048576)} MB): ${clipLink.url}\n` +
            `It stays open for ${Math.round(clipLink.expiresInSeconds / 60)} minutes. When they say they are done, call cast_get_upload with upload_id "${clipLink.uploadId}" to list the clips and their upload_ids. Nothing was spent.`;
          return ok(ftext, fdata);
        }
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
      description: 'Reports whether the file for an upload_id has arrived: pending (not yet), ready, rejected (the last file was not usable, with the reason; the link still works until it expires), expired, or gone. Free.',
      inputSchema: {
        type: 'object',
        properties: { upload_id: { type: 'string', description: 'The upload_id returned with the upload link, like cast_upload_0123abcd...' } },
        required: ['upload_id'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async handler(args) {
        const info = uploads.status(String(args.upload_id || ''));
        if (!info) throw fail('That upload_id does not exist for this Cast account.');
        if (info.kind === 'footage' && info.clips) {
          const list = info.clips.map((c) => ({ upload_id: c.uploadId, label: c.label, duration_seconds: c.durationSeconds, bytes: c.bytes }));
          const fdata = { upload_id: info.uploadId, kind: 'footage', status: list.length ? 'ready' : info.state, clips: list, remaining_files: info.remainingFiles, orientation: info.orientation };
          const summary = list.length ? list.map((c) => `${c.upload_id} "${c.label}" (${Math.round(c.duration_seconds)} s)`).join('; ') : 'no clips yet';
          const fnext = list.length ? 'Pass these as clips (upload_id and label) with backdrop "clips".' : (info.state === 'expired' ? 'The link expired. Request a new one with purpose footage.' : 'Not uploaded yet. Ask the user to open the link and add their clips.');
          return ok(`${info.uploadId}: ${list.length} clip${list.length === 1 ? '' : 's'}: ${summary}. ${fnext}`, fdata);
        }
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
