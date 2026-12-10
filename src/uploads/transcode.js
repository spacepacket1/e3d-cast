'use strict';

// Proxy transcode for uploaded footage (spec 5). Phone clips are large, variable and slow to cut, so on receipt
// each clip becomes a small fixed-format proxy and the original is deleted.
//
// The ffmpeg argument list is fixed. The only variable parts are two server-generated file paths and a size
// chosen from a two-entry table, so nothing the user sent (file name, label, container metadata) reaches a
// command line. No network protocols are allowed, the process runs at low priority, and it is killed after a
// hard timeout.

const fs = require('fs');
const { spawn } = require('child_process');

const SIZES = { portrait: [1080, 1920], landscape: [1920, 1080] };

function proxyArgs({ input, output, orientation, maxSeconds }) {
  const [w, h] = SIZES[orientation] || SIZES.portrait;
  const filter = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,fps=30`;
  return [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-protocol_whitelist', 'file',
    '-i', input,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-t', String(Math.ceil(maxSeconds) + 1),
    '-vf', filter,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-threads', '2',
    '-movflags', '+faststart',
    '-f', 'mp4', output,
  ];
}

function run(command, args, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'ignore', 'ignore'] });
    } catch (error) {
      return resolve({ ok: false, missing: true });
    }
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done({ ok: false, timedOut: true }); }, timeoutMs);
    child.on('error', (error) => done({ ok: false, missing: !!(error && error.code === 'ENOENT') }));
    child.on('close', (code) => done({ ok: code === 0 }));
  });
}

// Returns { ok: true, bytes } or { ok: false, reason, missing? }.
async function makeProxy({ input, output, orientation = 'portrait', maxSeconds = 60, timeoutMs = 180000, ffmpeg = process.env.CAST_FFMPEG || 'ffmpeg' }) {
  const args = proxyArgs({ input, output, orientation, maxSeconds });
  // low priority where `nice` exists, plain ffmpeg otherwise
  let result = await run('nice', ['-n', '10', ffmpeg, ...args], timeoutMs);
  if (result.missing) result = await run(ffmpeg, args, timeoutMs);
  if (result.missing) return { ok: false, missing: true, reason: 'Cast cannot process video right now.' };
  if (result.timedOut) { fs.rmSync(output, { force: true }); return { ok: false, reason: 'That clip took too long to process. Try a shorter or smaller clip.' }; }
  let bytes = 0;
  try { bytes = fs.statSync(output).size; } catch (_error) { bytes = 0; }
  if (!result.ok || bytes <= 0) { fs.rmSync(output, { force: true }); return { ok: false, reason: 'Cast could not convert that clip. It may use a format Cast does not support.' }; }
  return { ok: true, bytes };
}

module.exports = { makeProxy, proxyArgs, SIZES };
