# Spec 3: Upload link for chat attachments

Status: draft. Repos: e3d-cast (MCP tools, upload page, server), e3d-crypto (upload ownership and job input check). Effort 2-3 d.

## Problem

The hosted MCP, which is what Claude.ai and ChatGPT use, cannot read files from the user's computer or from chat
attachments. Today a music video or an audio-to-video job from the hosted connector needs a public URL to the audio, so
most users cannot do it. The local stdio MCP can upload (`kind: audio_file`), but few chat users run it.

## Goals

- From a hosted connector, the user can get their own audio file into a Cast job without making it public first.
- No weakening of the safety model: no anonymous uploads, bounded size, bounded lifetime.

## Non-goals

No file storage product: uploads live only as long as the job needs them. No support for video files beyond the audio
types already accepted.

## Design

### Flow

1. Agent calls `cast_request_upload` (hosted only; arguments `filename`, `size_bytes`, `purpose`:
   `music_video | transcript_audio`).
2. Server returns `{ upload_url, upload_id, expires_in_seconds: 1800, max_bytes }` and a text line the agent shows the
   user: "Open this link, drop your file, then tell me when it's done."
3. User opens `https://cast.e3d.ai/u/<token>`. A minimal page shows the file name expected, a drop zone and a progress
   bar, and uploads by streaming `PUT /ui-api/uploads/<token>` (raw body, not base64 JSON).
4. Agent calls `cast_get_upload` with `upload_id` (or just proceeds): returns `pending | ready | rejected` and file
   details (type, size, duration if probed).
5. Agent calls `cast_make_video` (spec 1) with `kind: "upload"` and `upload_id`. The quote uses the real size.

### Token and ownership

- `token` is 32 random bytes, URL-safe, stored hashed, **single use**, bound to the OAuth grant (credit key hash) that
  requested it, 30-minute expiry.
- The upload page needs no login: possession of the unguessable link is the authorization, as with the existing
  download links. The result is owned by the key bound to the token; creating a job with an `upload_id` owned by a
  different key fails in the API (`UPLOAD_NOT_OWNED`).
- Limits per grant: 5 open requests, 10 per day. Per file: 80 MB (README decision 3).

### Server-side checks on receipt

- Stream to a temp file with a byte counter; abort over `max_bytes` or over the declared size by more than 1%.
- Validate the type by content sniffing (magic bytes) against the allowed list (mp3, m4a, wav, mp4, aac, ogg, flac),
  not by filename or `Content-Type`. Probe duration with ffprobe; reject unreadable files.
- Written under the uploads dir with a server-generated name; nothing from the filename reaches a path or command.
- Delete after the job reaches a terminal state, or after 24 h if never used.
- `Cache-Control: no-store`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` on the page; the token never appears
  in logs (log the id only) and `/u/` is disallowed in `robots.txt`.

### Interaction with the existing endpoint

`POST /ui-api/uploads` (base64 JSON, used by the web UI and the local MCP) stays. The streaming endpoint shares the
validation code; the 80 MB base64 body is also the reason to prefer streaming for new clients.

## ChatGPT note (to verify, do not assume)

ChatGPT's apps framework may let a tool receive an attached file directly. If it does, `cast_make_video` could accept a
file reference there and skip the link. Check the current docs when preparing the directory submission (spec 4); the
upload link works everywhere regardless.

## Edge cases

- User never opens the link: expires, nothing charged, nothing stored.
- Wrong file or wrong type: page shows the reason; the token stays valid for another try until expiry.
- Duplicate upload to a used token: 409.
- Agent runs on the local server: `cast_request_upload` is not offered; `kind: audio_file` keeps working.

## Tests

- Unit: token generation, single use, expiry, ownership mismatch, size caps (declared and actual), magic-byte sniffing
  with spoofed names, path safety.
- Integration with stub API: request -> upload -> make video using a stub renderer.
- UI check of the upload page in headless Chrome (progress, error states, no token leakage in referrer or logs).

## Acceptance

In Claude.ai with the hosted connector: "make a music video from this mp3" with an attached file results in an upload
link, then a finished video, with no public URL involved.
