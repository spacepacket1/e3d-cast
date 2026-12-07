# Spec 1: One-call video tool, MCP prompts and tool polish

Status: **built** on branch `feat/mcp-make-video` (not merged or deployed). Deviations: the wait is capped by the server's max wait (60 s hosted, 120 s local), not 110 s; `cast://pricing` is static text that points to `cast_quote` as the authority (the API holds the real price constants); if a status check fails after the spend the tool returns the job id instead of an error. Repo: e3d-cast (`src/mcp/tools.js`, `src/mcp/server.js`, `src/mcp/http.js`, `docs/mcp.md`). Effort 1-2 d.

## Problem

Making a video today takes up to four tool calls: `cast_quote`, `cast_create_video`, `cast_get_job` (polling),
`cast_download_artifact` or `cast_get_download_link`. Agents often stop early, forget to poll, or ask the user
questions the server could answer. The server also advertises no prompts or resources (`prompts/list` and
`resources/list` return `[]` in `src/mcp/server.js`), so nothing tells a chat user what to ask for.

## Goals

- A user can say "make a video about X" and the agent finishes in one tool call plus at most one follow-up.
- Cast shows up in the client as a ready-to-use set of starter requests.
- Tool metadata is good enough to pass a directory review (spec 4).

## Non-goals

No new render features, no changes to pricing, no change to the safety model: spending stays bounded and the server
still never publishes or emails anything.

## Design

### 1. `cast_make_video`

Arguments: the same as `cast_create_video` (`kind`, `topic` / `transcript` / `url` / `path`, `preset`, `tier`,
`subtitle_style`, `backdrop`, `direction`, `title`, `end_card`) plus:

- `max_credits` (optional; decided Dec 7). Default: 200 for `short` and `transcript_short`, 400 for every other preset,
  and never above the per-video ceiling (`CAST_MCP_MAX_CREDITS` locally, 500 hosted). `cast_create_video` stays strict.
- `wait_seconds` (default 90, max 110 hosted, 120 local).

Behavior, in one handler that reuses the existing functions:

1. Build and send the quote. If the estimate exceeds `max_credits`, return the quote and **do not spend**.
2. Create the job with an idempotency key derived from the request (existing behavior).
3. Poll until the job is terminal or `wait_seconds` elapse.
4. On success return the job summary plus, **hosted**, a 15-minute download link for the video artifact (the same
   token flow as `cast_get_download_link`), or **local**, the downloaded file path with SHA-256 verified.
5. On timeout return `status: "running"`, the `job_id`, an estimated remaining time and the instruction "call
   `cast_get_job` with this id and wait_seconds again". Renders of long tracks take minutes, so this is the normal
   path for `youtube` and `music_space`; the tool description must say so.

Result is both text (short, human readable: what it cost, link, how long) and `structuredContent` (`job_id`, `status`,
`credits_spent`, `credits_remaining`, `artifacts[]`, `download_url`, `expires_at`).

### 2. `cast_get_job` returns the link

When a job succeeded on the hosted server, include the download link for the video artifact directly. This removes the
last extra call. `cast_get_download_link` stays for thumbnails, captions and metadata.

### 3. Tool annotations

Add MCP annotations to every tool (hints, not security controls):

| Tool | readOnlyHint | destructiveHint | idempotentHint | openWorldHint |
|---|---|---|---|---|
| `cast_capabilities`, `cast_quote`, `cast_get_balance`, `cast_get_job`, `cast_get_download_link` | true | false | true | false |
| `cast_create_video`, `cast_make_video` | false | false | true (idempotency key) | true (fetches `url` inputs) |
| `cast_download_artifact` (local) | false | false | true | false |

Add a `title` to each tool and rewrite descriptions to lead with when to use it ("Use this when the user wants a
finished video from a topic, script or audio") and what it costs ("Spends credits; quotes first").

### 4. Prompts (`prompts/list`, `prompts/get`)

Server declares the `prompts` capability. Starter prompts, each a parameterized user message that steers the agent to
`cast_make_video`:

- `video_from_topic` (topic, length: short | youtube)
- `video_from_script` (script)
- `music_video` (audio_url or file, direction)
- `greeting_card` (occasion, recipient note)

The prompt text states the presets, tells the agent to show the quoted price, and tells it not to ask for options that
have defaults.

### 5. Resources

Read-only resources: `cast://pricing` (credit costs per preset, pack prices) and `cast://guide` (presets, what each
produces, limits, music-video direction examples). Generated from the same constants the quote uses so they cannot
drift.

## Edge cases

- Hosted per-day credit limit reached: return the existing error with the reset time, spend nothing.
- Same request retried while the first job runs: idempotency returns the same job; the handler just resumes waiting.
- Client cancels the call: the job keeps running; the user can fetch it with `cast_get_job`.
- `kind: audio_file` on hosted: refuse with a pointer to the upload tool (spec 3) once it exists.

## Tests

- `test/mcp.test.js`: quote above `max_credits` refuses without spending; success path returns link and structured
  result; timeout returns running state; retry resumes the same job; annotations present on every tool; prompts
  list/get validate arguments; resources match the quote constants.
- `test/oauth-mcp.test.js`: hosted path returns a working `/mcp/dl/<token>` link.
- Local end to end with the existing stack and MCP driver script using stub renders.

## Acceptance

From a fresh Claude Code session, "make a 30 second video about black holes" produces a download link with exactly one
tool call after the agent decides on parameters, and the price shown matches the credits charged.

## Open questions

- Default `max_credits` versus required (README decision 1).
- Whether ChatGPT's connector needs `structuredContent` schemas declared as `outputSchema` (check during spec 4).
