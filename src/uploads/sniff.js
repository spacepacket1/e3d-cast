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

module.exports = { sniffAudio, probeDuration, TYPES };
