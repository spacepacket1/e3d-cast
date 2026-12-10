'use strict';

// Content-based audio detection and probing for hosted uploads. The file name and Content-Type the
// client sends are never trusted: the type comes from the first bytes, and the stored name is built
// by the server from a random id plus an extension chosen here.

const { spawn } = require('child_process');

const TYPES = {
  mp3: { ext: '.mp3', contentType: 'audio/mpeg' },
  aac: { ext: '.aac', contentType: 'audio/aac' },
  m4a: { ext: '.m4a', contentType: 'audio/mp4' },
  mp4: { ext: '.mp4', contentType: 'video/mp4' },
  wav: { ext: '.wav', contentType: 'audio/wav' },
  ogg: { ext: '.ogg', contentType: 'audio/ogg' },
  flac: { ext: '.flac', contentType: 'audio/flac' },
};

function sniffAudio(head) {
  if (!Buffer.isBuffer(head) || head.length < 12) return null;
  const ascii = (from, to) => head.toString('latin1', from, to);
  if (ascii(0, 3) === 'ID3') return TYPES.mp3;
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) {
    const version = (head[1] >> 3) & 3;
    const layer = (head[1] >> 1) & 3;
    if (version === 1) return null; // reserved
    return layer === 0 ? TYPES.aac : TYPES.mp3; // layer bits 00 mean ADTS AAC
  }
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    return brand === 'M4A ' || brand === 'M4B ' ? TYPES.m4a : TYPES.mp4;
  }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return TYPES.wav;
  if (ascii(0, 4) === 'OggS') return TYPES.ogg;
  if (ascii(0, 4) === 'fLaC') return TYPES.flac;
  return null;
}

// Returns { ok: true, durationSeconds, probed: true }, { ok: false } when the file is not readable
// media, or { ok: true, probed: false } when ffprobe is not installed on this machine.
function probeDuration(filePath, { ffprobe = process.env.CAST_FFPROBE || 'ffprobe', timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (_error) {
      return resolve({ ok: true, probed: false });
    }
    let out = '';
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done({ ok: false }); }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (out.length < 200) out += chunk; });
    child.on('error', (error) => done(error && error.code === 'ENOENT' ? { ok: true, probed: false } : { ok: false }));
    child.on('close', (code) => {
      const seconds = Number.parseFloat(out.trim());
      if (code === 0 && Number.isFinite(seconds) && seconds > 0) return done({ ok: true, probed: true, durationSeconds: Math.round(seconds * 10) / 10 });
      return done({ ok: false });
    });
  });
}

// ---- video footage (spec 5) ----------------------------------------------------------------------
// Clips for the "my own clips" backdrop. Same rule as audio: the container is decided from the first bytes.

const VIDEO_TYPES = {
  mp4: { ext: '.mp4', contentType: 'video/mp4' },
  mov: { ext: '.mov', contentType: 'video/quicktime' },
  webm: { ext: '.webm', contentType: 'video/webm' },
};
// ISO base media brands that phones and editors write for video. Audio-only brands (M4A, M4B) are not listed.
const VIDEO_BRANDS = new Set(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'hvc1', 'hev1', 'hevc']);

function sniffVideo(head) {
  if (!Buffer.isBuffer(head) || head.length < 16) return null;
  if (head.toString('latin1', 4, 8) === 'ftyp') {
    const brand = head.toString('latin1', 8, 12);
    if (brand === 'qt  ') return VIDEO_TYPES.mov;
    return VIDEO_BRANDS.has(brand) ? VIDEO_TYPES.mp4 : null;
  }
  // EBML header; the DocType ("webm") sits within the first few dozen bytes
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return head.includes(Buffer.from('webm', 'latin1')) ? VIDEO_TYPES.webm : null;
  }
  return null;
}

function fraction(text) {
  const m = /^(\d+)\/(\d+)$/.exec(String(text || ''));
  if (!m || Number(m[2]) === 0) return 0;
  return Number(m[1]) / Number(m[2]);
}

// Reads a clip with ffprobe and decides whether Cast will use it. Never trusts the container's own claims
// beyond what these checks need. Returns { ok: true, durationSeconds, width, height, fps, hasAudio } or
// { ok: false, reason } (reason is safe to show to the user), or { ok: true, probed: false } without ffprobe.
function probeVideo(filePath, { ffprobe = process.env.CAST_FFPROBE || 'ffprobe', timeoutMs = 20000, maxSeconds = 60, maxSide = 4096 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', filePath], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (_error) {
      return resolve({ ok: true, probed: false });
    }
    let out = '';
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done({ ok: false, reason: 'Cast could not read that video in time.' }); }, timeoutMs);
    child.stdout.on('data', (chunk) => { if (out.length < 400000) out += chunk; });
    child.on('error', (error) => done(error && error.code === 'ENOENT' ? { ok: true, probed: false } : { ok: false, reason: 'Cast could not read that video.' }));
    child.on('close', (code) => {
      let info;
      try { info = JSON.parse(out); } catch (_error) { info = null; }
      if (code !== 0 || !info || !Array.isArray(info.streams)) return done({ ok: false, reason: 'Cast could not read that file as a video. It may be corrupt or not really a video.' });
      const streams = info.streams;
      if (streams.length > 8) return done({ ok: false, reason: 'That video has too many tracks.' });
      const video = streams.filter((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
      const pictures = streams.filter((s) => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic);
      const audio = streams.filter((s) => s.codec_type === 'audio');
      if (streams.some((s) => s.codec_type === 'attachment') || pictures.length) return done({ ok: false, reason: 'That file has attachments or cover art inside it. Export a plain video and try again.' });
      if (video.length !== 1) return done({ ok: false, reason: video.length === 0 ? 'That file has no video track.' : 'That file has more than one video track.' });
      if (audio.length > 1) return done({ ok: false, reason: 'That file has more than one audio track.' });
      // data and subtitle tracks (phone metadata, timecodes) are tolerated: the proxy step drops them
      const v = video[0];
      const width = Number(v.width);
      const height = Number(v.height);
      if (!(width >= 64 && height >= 64) || width > maxSide || height > maxSide) return done({ ok: false, reason: `The picture size must be between 64 and ${maxSide} pixels on each side.` });
      const fps = fraction(v.avg_frame_rate) || fraction(v.r_frame_rate);
      if (!(fps >= 1 && fps <= 120)) return done({ ok: false, reason: 'The frame rate of that video is not usable (1 to 120 frames per second).' });
      const seconds = Number.parseFloat(info.format && info.format.duration);
      if (!Number.isFinite(seconds) || seconds <= 0) return done({ ok: false, reason: 'Cast could not work out how long that video is.' });
      if (seconds > maxSeconds) return done({ ok: false, reason: `That clip is ${Math.round(seconds)} seconds long. Clips can be up to ${maxSeconds} seconds.` });
      return done({ ok: true, probed: true, durationSeconds: Math.round(seconds * 10) / 10, width, height, fps: Math.round(fps * 100) / 100, hasAudio: audio.length === 1 });
    });
  });
}

module.exports = { sniffAudio, probeDuration, sniffVideo, probeVideo, TYPES, VIDEO_TYPES };
