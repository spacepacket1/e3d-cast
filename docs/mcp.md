# Cast MCP server

Two ways to use it: the **hosted** server at `https://cast.e3d.ai/mcp` (sign in through the Cast website, nothing to
install) or the **local** stdio server (below). Both expose the same tools.

## Hosted (recommended)

Claude.ai / Claude Desktop: Settings -> Connectors -> Add custom connector -> `https://cast.e3d.ai/mcp`. A Cast sign-in
page opens; paste your credit key, review what the app may do, and approve.

Claude Code:

```bash
claude mcp add --transport http cast https://cast.e3d.ai/mcp
```

Then run `/mcp` in Claude Code and choose Authenticate. Clients without OAuth support can send the credit key directly
as `Authorization: Bearer e3d_cast_pay_...`.

How sign-in works: OAuth 2.1 with PKCE (S256 only) and dynamic client registration. Your credit key is checked, then
stored encrypted (AES-256-GCM) on the server; the app only ever receives a revocable access token (1 hour) and a
rotating refresh token (30 days). Reuse of a refresh token or authorization code revokes the grant. See and revoke
connected apps at https://cast.e3d.ai/account.html ("Connected apps").

Hosted limits (stricter than local): 500 credits per video, 1500 credits per day per connection, 60 requests per
minute, and each tool call returns within about 25 s (`cast_make_video` and `cast_get_job` stop waiting early and
give the job id; poll again with `cast_get_job`). The server cannot write files, so `cast_download_artifact` is replaced by
`cast_get_download_link` (a 15-minute link). Self-hosters configure the hosted server with `CAST_HOSTED_MCP=off`,
`CAST_HOSTED_MCP_MAX_CREDITS`, `CAST_HOSTED_MCP_DAILY_CREDITS`, `CAST_HOSTED_MCP_CALL_BUDGET_SEC` (default 25),
`CAST_OAUTH_DIR` (default `<storage>/oauth`),
`CAST_OAUTH_SECRET` (64 hex chars or any string; otherwise a 0600 `secret.key` is generated in the OAuth dir) and
`CAST_PUBLIC_BASE_URL`.

## Local (stdio)

`bin/e3d-cast-mcp.js` is a [Model Context Protocol](https://modelcontextprotocol.io) server (stdio) that lets an AI agent
quote, make and download Cast videos. It is zero-dependency Node (>= 20) and runs on the user's machine; it talks to
`https://cast.e3d.ai` with the user's own credit key.

## Install

Claude Code:

```bash
claude mcp add cast -e CAST_CREDIT_KEY=e3d_cast_pay_... -- npx -y github:spacepacket1/e3d-cast
```

Claude Desktop, Cursor, VS Code and other clients (JSON config):

```json
{
  "mcpServers": {
    "cast": {
      "command": "npx",
      "args": ["-y", "github:spacepacket1/e3d-cast"],
      "env": { "CAST_CREDIT_KEY": "e3d_cast_pay_..." }
    }
  }
}
```

From a clone: `node /path/to/e3d-cast/bin/e3d-cast-mcp.js`.

Get a credit key by buying credits at https://cast.e3d.ai and copying it from https://cast.e3d.ai/account.html.
`cast_quote` and `cast_capabilities` work with no key at all.

## Tools

| Tool | Spends credits | What it does |
|---|---|---|
| `cast_capabilities` | no | Input kinds, presets, tier limits, caption styles |
| `cast_quote` | no | Estimate the cost of a video before making it |
| `cast_make_video` | **yes** | One call: quote, start, wait, and return the result (a download link on the hosted server, a saved file locally). `max_credits` is optional: it defaults to 200 for `short`/`transcript_short` and 400 for other presets, and a higher quote is returned without spending. A long render may still be running when it returns; call `cast_get_job` |
| `cast_create_video` | **yes** | Start a render and return at once. Requires `max_credits`; quotes first and refuses if the estimate is higher |
| `cast_get_job` | no | Job status; `wait_seconds` (max 120) waits for completion and lists artifacts |
| `cast_download_artifact` | no | (local only) Save the video, captions, thumbnail or metadata to disk, SHA-256 verified |
| `cast_get_download_link` | no | (hosted only) Temporary download URL for an artifact |
| `cast_get_balance` | no | Credit balance for the configured key |
| `cast_request_upload` | no | (hosted only) One-time link where the user uploads their own audio file, or several video clips (`purpose: "footage"`) |
| `cast_get_upload` | no | (hosted only) Has the file arrived? pending, ready, rejected, expired or gone; for a footage link, lists the clips and their ids |

Prompts and resources: the server offers four starter prompts (`video_from_topic`, `video_from_script`, `music_video`, `greeting_card`) and two resources (`cast://pricing`, `cast://guide`) that clients can show as ready-made requests.

Inputs (`kind`): `prompt` (a topic; Cast writes the script), `card` (greeting card, with `occasion`), `transcript`
(your own script), `url` (public link to audio). Typical flow: `cast_make_video` (then `cast_get_job` with `wait_seconds: 90` if it reports the render is still running). On the hosted server
`cast_get_job` returns the download link once the job has succeeded. For an explicit spend limit: `cast_quote` -> `cast_create_video` ->
`cast_get_job` -> `cast_download_artifact`.

## Safety model

Anything that spends money is bounded, and the server never publishes or emails anything.

- `max_credits` is required on every `cast_create_video`. The job is refused **before any spend** if the quote is higher.
- `CAST_MCP_MAX_CREDITS` (default 1000) is a hard ceiling per video that the agent cannot raise.
- `CAST_MCP_READ_ONLY=1` removes the ability to create videos.
- Identical create requests within 10 minutes share an idempotency key, so a retried call cannot double-spend. Pass
  `idempotency_key` to control this yourself.
- At most `CAST_MCP_MAX_CONCURRENT_SPENDS` (default 2) videos are started at once.
- There is deliberately no tool to email a card to a recipient or to publish to a platform.
- The credit key is sent only as a Bearer header to `CAST_API_URL`, redirects are refused, and the key is scrubbed from
  every tool result, error and log line. Logs go to stderr; stdout carries only protocol messages.
- Downloads are written only to `CAST_MCP_DOWNLOAD_DIR`, with fixed filenames built from validated ids.

## Configuration

| Variable | Default | |
|---|---|---|
| `CAST_CREDIT_KEY` (alias `CAST_API_KEY`) | none | Your credit key |
| `CAST_API_URL` | `https://cast.e3d.ai` | https only (http allowed for localhost) |
| `CAST_MCP_MAX_CREDITS` | 1000 | Hard per-video credit ceiling |
| `CAST_MCP_READ_ONLY` | off | `1` disables `cast_create_video` |
| `CAST_MCP_DOWNLOAD_DIR` | `./cast-downloads` | Where artifacts are saved |
| `CAST_MCP_MAX_DOWNLOAD_MB` | 500 | Largest file it will download |
| `CAST_MCP_MAX_CONCURRENT_SPENDS` | 2 | |
| `CAST_MCP_TIMEOUT_SEC` | 60 | Per HTTP request |
| `CAST_MCP_CALL_BUDGET_SEC` | 0 (none) | Most seconds one tool call may take; waiting for a render stops early to fit |
| `CAST_MUSIC_MAX_SECONDS` | 60 | Longest track for a music video; keep in step with the API and worker |

## Notes

- Transcript jobs send the script both as `input.text` and as `options.transcriptText`. The worker renders
  `options.transcriptText`; if it is missing the video shows the placeholder "Transcript redacted in queue record".
- For `prompt` and `card` jobs the quote is an estimate: the render part depends on the generated script length.
- Artifacts expire after about a week. Download what you want to keep.

## Tests

`npm test` runs (including `test/oauth-mcp.test.js` for the hosted flow) against stub APIs (no network, no credits), including a real stdio child process.

## music_space preset

`preset: "music_space"` makes a music video: a 16:9 flight through Hubble and Webb nebulae, wormholes and a black hole, synced to the track (up to 60 seconds for now, no transcription; the cap is configurable server-side). Priced flat (350 credits starter / 300 pro). Rendering takes roughly 4x the track length, so wait with `cast_get_job` several times.

Give it the audio with `kind: "url"` (a public link) or, on the local stdio server only, `kind: "audio_file"` with `path` (an mp3, m4a, wav or mp4 on your machine, up to 80 MB; Cast uploads it for you after the quote is accepted). The hosted server cannot read your files, so use a URL there.

### Directing the music video

`direction` (music_space only, up to 500 characters) tells the video how to behave in plain words, for example "calm and slow, warm colours, two black holes late in the song, only a short time inside each". Cast turns it into a bounded plan: the order and relative length of nebulae, wormholes and black holes, camera energy, and warm or cool colours. It can steer only those things, and it never changes the price. Without `direction` you get the default journey.

## backdrop

Transcript-style videos (`prompt`, `card`, `transcript`, and audio presets `short`/`youtube`) take `backdrop: "auto"` (default: AI-picked stock footage, but lines about space get NASA/ESA/CSA Hubble and Webb images), `"stock"` (stock footage only) or `"nasa"` (Hubble and Webb images for every line). `music_space` always uses the NASA images and rejects `backdrop`.

`backdrop: "clips"` (hosted server, purchased credits only) uses the user's own video clips instead of stock footage; see [Your own clips](#your-own-clips-as-the-backdrop-hosted) below.

## Uploading a file from a chat (hosted)

The hosted server cannot read chat attachments or files on the user's computer. For audio that is not at a public
URL, the agent asks for an upload link:

1. `cast_request_upload` (optional `filename`, `size_bytes`, `purpose`) returns `https://cast.e3d.ai/u/<token>` and an `upload_id`.
2. The agent shows the link; the user opens it and drops the file (mp3, m4a, wav, aac, ogg, flac or mp4, up to 80 MB).
3. `cast_get_upload` with the `upload_id` returns `ready` (or `rejected` with the reason; the same link still works).
4. `cast_quote` and `cast_create_video` with `kind: "upload"` and `upload_id`, for example `preset: "music_space"`.

The link works for one successful upload and expires after 30 minutes. It belongs to the credit key that asked for
it: only that key can use the upload. Each key can have 5 links open and request 10 a day. The file type is checked from
its bytes (not the file name), the file is probed with ffprobe, and uploads are deleted 24 hours after they arrive.
Self-hosters: `CAST_HOSTED_UPLOAD_MAX_MB` (default 80) sets the size limit.

## Your own clips as the backdrop (hosted)

Instead of stock footage, a video can use the user's own clips (a workout, a product demo, a trip). Each line of the
script plays over the clip whose label fits it best. Clips need purchased credits (not the free first video) and cost a
small fee per clip on top of the video price (5 credits per clip; `cast_quote` shows it).

1. `cast_request_upload` with `purpose: "footage"` (optional `orientation`: `portrait` for `short` and
   `transcript_short`, which is the default, or `landscape` for `youtube`) returns a page link and an `upload_id` for the link.
2. The user opens the link and adds up to 10 clips (mp4, mov or webm, each up to 60 seconds and 150 MB, 400 MB in total),
   with a short label for each, such as "muscle-up".
3. `cast_get_upload` with the link's `upload_id` lists the clips: each has its own `upload_id` and label.
4. `cast_quote`, `cast_create_video` or `cast_make_video` with `backdrop: "clips"` and
   `clips: [{ "upload_id": "cast_upload_...", "label": "muscle-up" }, ...]` (the label is optional and defaults to the one given
   at upload). `music_space` does not take clips.

The link stays open for 30 minutes and can take several clips. Each clip is checked from its bytes (not its name), probed
with ffprobe, converted to a 1080x1920 (or 1920x1080) H.264 proxy without audio, and the original is deleted at once.
Proxies are deleted after 24 hours. A clip belongs to the credit key that uploaded it: naming another key's clip is
refused before anything is quoted or spent. Clip audio is never used, and the clip pictures are not sent to any AI
provider: only the labels and the script lines are used to choose a clip for each line.

The web UI offers the same as "My own clips" under Background visuals once a paid credit key is added.
Self-hosters: `CAST_FOOTAGE_MAX_MB` (150), `CAST_FOOTAGE_TOTAL_MB` (400), `CAST_FOOTAGE_MAX_FILES` (10) and
`CAST_FOOTAGE_MAX_SECONDS` (60) set the limits; ffmpeg and ffprobe must be installed on the server that runs `cast-ui`.
