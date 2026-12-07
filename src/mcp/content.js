'use strict';

// Static MCP content: starter prompts (prompts/list, prompts/get) and read-only resources (resources/list, resources/read).
// Prices here are the typical ones; cast_quote is always the authority, and every text says so.

const MAX_TOPIC = 500;
const MAX_SCRIPT = 20000;
const MAX_DIRECTION = 500;

function argError(message) {
  const error = new Error(message);
  error.code = -32602;
  return error;
}

function text(args, name, { required = false, max }) {
  const value = args[name];
  if (value === undefined || value === null || value === '') {
    if (required) throw argError(`Missing required argument: ${name}`);
    return '';
  }
  if (typeof value !== 'string') throw argError(`Argument ${name} must be a string`);
  if (value.length > max) throw argError(`Argument ${name} is too long (max ${max} characters)`);
  return value.trim();
}

const COMMON = 'Show the user the quoted price from the tool result. Do not ask about options that have defaults. Cast only makes the file; it does not publish or email anything.';

const PROMPTS = [
  {
    name: 'video_from_topic',
    title: 'Video from a topic',
    description: 'Make a captioned video about a topic. Cast writes the script.',
    arguments: [
      { name: 'topic', description: 'What the video is about, in a sentence or two', required: true },
      { name: 'length', description: '"short" (vertical, about 30 s, the default) or "youtube" (widescreen, longer; costs more)', required: false },
    ],
    build(args) {
      const topic = text(args, 'topic', { required: true, max: MAX_TOPIC });
      const length = text(args, 'length', { max: 20 }).toLowerCase() || 'short';
      if (!['short', 'youtube'].includes(length)) throw argError('length must be "short" or "youtube"');
      const preset = length === 'youtube' ? 'youtube' : 'transcript_short';
      return `Use Cast to make a ${length === 'youtube' ? 'widescreen YouTube-style' : 'short vertical'} video about this topic: ${JSON.stringify(topic)}. ` +
        `Call cast_make_video with kind "prompt", topic set to that text, and preset "${preset}". ${COMMON}`;
    },
  },
  {
    name: 'video_from_script',
    title: 'Video from my script',
    description: 'Turn a script you already wrote into a narrated, captioned video.',
    arguments: [{ name: 'script', description: 'The script text, ideally "Host: ...\\nGuest: ..." lines', required: true }],
    build(args) {
      const script = text(args, 'script', { required: true, max: MAX_SCRIPT });
      return `Use Cast to turn this script into a narrated, captioned video. Call cast_make_video with kind "transcript" and the script below as the transcript argument. ${COMMON}\n\n<script>\n${script}\n</script>`;
    },
  },
  {
    name: 'music_video',
    title: 'Music video from a song',
    description: 'Make a music-synced journey through Hubble and Webb nebulae, wormholes and a black hole.',
    arguments: [
      { name: 'audio_url', description: 'Public https link to an mp3/m4a/wav (use the upload tool for a file on your computer)', required: true },
      { name: 'direction', description: 'Optional: how the video should behave, e.g. "calm and slow, warm colours, two black holes late"', required: false },
    ],
    build(args) {
      const url = text(args, 'audio_url', { required: true, max: 2000 });
      try { new URL(url); } catch (_error) { throw argError('audio_url must be a valid https link'); }
      const direction = text(args, 'direction', { max: MAX_DIRECTION });
      return `Use Cast to make a music video from this audio link: ${url}. Call cast_make_video with kind "url", url set to that link, and preset "music_space"` +
        `${direction ? `, and direction set to ${JSON.stringify(direction)}` : ''}. Music videos are limited to about 60 seconds of audio for now and can take several minutes to render, so if the result says it is still running, keep calling cast_get_job. ${COMMON}`;
    },
  },
  {
    name: 'greeting_card',
    title: 'Video greeting card',
    description: 'Make a short personal video card for an occasion.',
    arguments: [
      { name: 'occasion', description: 'birthday, congratulations or custom (default birthday)', required: false },
      { name: 'note', description: 'Who it is for and anything to mention', required: true },
    ],
    build(args) {
      const occasion = text(args, 'occasion', { max: 20 }).toLowerCase() || 'birthday';
      if (!['birthday', 'congratulations', 'custom'].includes(occasion)) throw argError('occasion must be birthday, congratulations or custom');
      const note = text(args, 'note', { required: true, max: MAX_TOPIC });
      return `Use Cast to make a short ${occasion} video card. Call cast_make_video with kind "card", occasion "${occasion}", and topic set to ${JSON.stringify(note)}. ${COMMON}`;
    },
  },
];

const PRICING = `# Cast pricing (typical)

Credits are spent per video, quoted before you spend. **cast_quote is the exact price; use it.** Starter pack: 2,000 credits for $9 (see https://cast.e3d.ai/pricing.html for all packs). On-chain: 1 E3D = 1,000 credits.

| What | Typical credits |
|---|---|
| Short vertical video from a topic or script (transcript_short) | about 100 + 5 per 1,000 script characters |
| Short vertical video from audio (short) | 150 |
| Widescreen from a script (transcript_video) | about 125 + 5 per 1,000 characters |
| Widescreen from audio (youtube) | 500 |
| Music video (music_space) | 350 |
| Revision of a finished video | 50 |

cast_make_video defaults its spending limit to 200 credits for short presets and 400 for others; a higher quote is returned to you without spending.
`;

const GUIDE = `# Using Cast

Cast turns a topic, a script or audio into a finished captioned video. Quote is free; making a video spends credits.

## Inputs (kind)
- prompt: a topic; Cast writes the script. card: same, as a greeting card (occasion).
- transcript: your own script.
- url: public https link to audio. audio_file: a file on this machine (local MCP server only).

## Presets
- short / transcript_short: vertical 9:16 for Shorts, Reels, TikTok.
- youtube / transcript_video: widescreen 16:9.
- music_space: a music-synced flight through Hubble and Webb nebulae, wormholes and a black hole. Up to about 60 s of audio. Optional direction (max 500 characters) tells it how to behave: "calm and slow, warm colours, two black holes late in the song".

## Backdrop (not music_space)
auto (default: stock video, space images for space topics), stock, nasa.

## Typical flow
cast_make_video does everything in one call. If it reports "running", call cast_get_job with the job_id and wait_seconds until it succeeds; the result includes the download link.

Cast never publishes or emails anything. Artifacts expire after about a week.
`;

const RESOURCES = [
  { uri: 'cast://pricing', name: 'pricing', title: 'Cast pricing', description: 'Typical credit cost per preset and how to get the exact price', mimeType: 'text/markdown', text: PRICING },
  { uri: 'cast://guide', name: 'guide', title: 'Using Cast', description: 'Inputs, presets, backdrops, music-video direction and the usual flow', mimeType: 'text/markdown', text: GUIDE },
];

module.exports = { PROMPTS, RESOURCES, argError };
