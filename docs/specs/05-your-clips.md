# Spec 5: Your own clips as the backdrop

Status: draft, not built. Repos: e3d-cast (upload, web UI, MCP), e3d-pod2vid (render), e3d-crypto (API options, quote). Effort 4-6 d.

## Problem

Cast's footage comes from Pexels (stock) or NASA images, picked by the AI from each script line. For specific content
the match is poor. A check on Dec 10 of a gym routine (muscle-ups, handstands, sled push, burpees, assault bike) found
good stock for handstands and assault bike, only pull-ups for muscle-ups, and snow sledding and dog sleds for "sled push".
Creators with their own footage (workouts, product demos, travel, cooking) cannot use Cast at all, and their own clips
are what already performs for them.

## Goals

- A user uploads their own video clips and gets a finished captioned video with a voice, where each script line plays
  over the clip that fits it.
- Web UI first (the story people will see), then the hosted MCP.
- Same safety model as spec 3: bounded size and lifetime, nothing trusted from file names, no anonymous storage.

## Non-goals

No video editor: no timeline, trimming UI or transitions picker. No vision model in v1 (clips are matched by the user's
labels, not by looking at them). No long-term clip library. No music licensing features.

## Design

### Inputs

- `backdrop: "clips"` (new value next to `auto | stock | nasa`) plus `clips: [{ upload_id, label }]`.
- 1 to 10 clips. Per clip: at most 60 s and 150 MB. Total at most 400 MB. Phone footage (HEVC/H.264, `.mp4` or `.mov`,
  also `.webm`) is the target; the 80 MB audio limit from spec 3 does not apply to `purpose: footage`.
- `label` is a short text (at most 60 characters) the user gives each clip, for example "muscle-up", "sled push". It
  defaults to the file name without the extension.
- Voice: `tts` (default, as today) or `none` (v2: user's own audio file, see Directory note).

### Upload

- Reuse the spec 3 link and store. `purpose: footage` allows several files per link (up to 10) and the page shows a
  label box per file. The token stays single use per file batch, 30 minutes, bound to the same credit key.
- New content sniffing for video containers (ISO base media `ftyp` brands `isom`, `mp41`, `mp42`, `qt  `, `hevc`;
  WebM/EBML), still decided from the first bytes, never from the name or `Content-Type`. `ffprobe` must find exactly one
  video stream, at most one audio stream, no attachments or data streams, a sane frame rate and resolution (reject over
  4096 px on a side), and a duration inside the limit.
- Stored under a server-generated name. Deleted when the job ends, or after 24 h.

### Proxy transcode (on receipt, before the job)

Phone clips are big and slow to cut. On receipt the server makes a 1080x1920 (or 1920x1080 for youtube) H.264 proxy at
30 fps with audio stripped, using `ffmpeg` with a fixed argument list, a hard timeout, `nice`, and no network protocols
(`-protocol_whitelist file`). The original is deleted after the proxy exists. The quote uses the proxy duration.

### Matching and cutting (e3d-pod2vid)

- New `BROLL_PROVIDER=clips`. The worker receives a `clips` list in the manifest (proxy path, label, duration).
- For each script line the existing AI step already produces a search query. In `clips` mode it instead picks one clip
  from the label list (text only; the labels and the line go to the model, never the video). It may reuse a clip, and
  every clip is used at least once when there are enough lines. Fallback if the model fails: round-robin in upload order.
- Each line is cut from the clip's start (v1) or a deterministic offset (seeded by job id), looped if the line is longer
  than the clip, cropped to fill the frame. Clip audio is dropped.
- Captions, voice, title card, end card and watermark logic are unchanged.

### API (e3d-crypto)

- Accept `backdrop: "clips"` only when a `clips` array is present and every `upload_id` is owned by the calling key
  (`UPLOAD_NOT_OWNED` otherwise, as spec 3).
- Quote: the preset price plus a per-clip handling fee (proposed: 5 credits per clip). **Not available on the free
  welcome tier**, because it stores and transcodes user files.
- Refund on failure follows the existing rules.

### Web UI first

On the main job form, a "Use my own clips" option shows a multi-file drop zone with a label field per file, then the
usual topic or script box. The free-video homepage box does not change. MCP follows: `cast_request_upload` with
`purpose: footage` and `cast_make_video` with `backdrop: "clips"` and `clips`. Tool descriptions stay declarative.

## Privacy and policy

- The privacy page gains one line: uploaded video clips are processed to make your video, deleted when the job ends or
  after 24 hours, and never used to train anything or sent to a stock provider. Clip labels and script lines are sent to
  Anthropic to choose which clip fits a line. The clip pixels are not sent to any AI provider in v1.
- Terms: the user must have the right to use the footage (people in it, music in the audio is stripped).

## Directory note

This is the more listable shape of Cast. With `voice: none` (user's own audio file, captions and cuts only) no AI model
generates audio or video, which removes the objection behind the Claude directory's AI-media exclusion. It still needs
Anthropic's confirmation; do not claim it before then. With `voice: tts` the objection stands.

## Edge cases

- A clip fails the probe: the upload is rejected with the reason; the others are kept.
- More script lines than clips: clips are reused. Fewer: the extra clips are unused and not charged.
- Portrait clip in a 16:9 preset (and the reverse): cropped to fill, centre crop, with a note in the job result.
- Clip with only a few seconds: looped under the line.
- Delete on expiry races a running job: the proxy is copied into the job directory when the job starts.

## Tests

- Upload: video sniffing accepts the listed containers and rejects renamed audio, truncated files and files with extra
  streams; label length and count limits; a batch over the total size is refused; ownership check.
- Transcode: argument list is fixed and contains no input-derived text; timeout kills it; the original is deleted.
- Render: synthetic clips (generated with `ffmpeg testsrc`) and a stub script produce a video whose cut list matches the
  matching step; the fallback round-robin runs when the model reply is invalid.
- Quote: per-clip fee and the welcome-tier refusal.
- No test spends real credits. Local end to end uses the existing stack and a throwaway venv, as for the music video.

## Acceptance

From the web UI, a user uploads five clips labelled muscle-up, handstand, sled push, burpees and assault bike, enters a
topic, and gets a captioned vertical video where each named move plays over its own clip. Then the same through Claude
with the MCP, with the price quoted first.

## Open decisions for Chris

1. Limits: 10 clips, 60 s and 150 MB each, 400 MB total. OK?
2. Handling fee: 5 credits per clip. OK, or free?
3. v1 voice: `tts` only, with `none` (your own audio) as v2. OK?
4. Paid keys only (no free welcome video with clips). OK?
5. Build order: UI and API first, MCP after. OK?
