# Directory answer sheets: Claude and ChatGPT

Prepared Dec 7 2026 from the current submission docs (sources at the end). Everything here is a draft for Chris to review. Nothing has been submitted, and placeholders in [brackets] need an answer from Chris.

## Read this first: two blockers

**1. Claude's directory may not accept Cast at all.** The review criteria list unsupported use cases: connectors that "transfer money, cryptocurrency, or other financial assets" and connectors that "generate images, video, or audio through AI models" are not accepted. Cast does not transfer money, but its product is making videos, and its narration is AI text-to-speech. A strict reviewer could read that as AI video/audio generation. The portal's compliance step also has acknowledgments for "AI media generation" and "financial transactions". Recommendation: ask `mcp-review@anthropic.com` before submitting (draft in section A4). Cast already works today as a custom connector, which `/connect` documents.

**2. ChatGPT's guidelines forbid selling credits.** §5.1 says selling digital products or services, "including subscriptions, digital content, tokens, or credits", is not allowed, plugins "may conduct commerce only for physical goods", and plugins must not link to checkout or promote upgrades. §1.3 says listing copy must not advertise pricing, free trials or promotions. Cast is credit-based, and today its tool results link to the account page to buy credits. A ChatGPT version would at least need: no purchase links in any tool output, a listing with no pricing or free-trial language, and an answer from OpenAI on whether spending credits bought on our own site is acceptable. Recommendation: ask OpenAI's review team before building the package (draft in section B5).

If either answer is no, Cast stays a custom connector plus the official MCP registry listing (published Dec 7), which is not affected.

## Things to fix on our side before either submission

| Item | Why | Size |
|---|---|---|
| Privacy page is about 1,600 characters and does not mention uploaded files (deleted after 24 h), the welcome-grant records (hashed IP and cookie id, 30 days), connected-app tokens, Cloudflare Turnstile, or the AI providers that receive your input (OpenAI text-to-speech, Anthropic for scripts and music direction, AssemblyAI for transcription, Pexels for footage) | Both directories need data categories, purposes, recipients, retention and user controls. Missing or incomplete policies are rejected | 0.5 d to draft, Chris to approve wording |
| Support contact | Both require one. The privacy page already names `support@e3d.ai` | Confirm it is monitored |
| Tool results link to the account page to buy credits | Fine for Claude, not for ChatGPT (§5.1) | Small, needs a ChatGPT-specific mode |
| `destructiveHint` on `cast_create_video` and `cast_make_video` is `false` | OpenAI's guide says "being able to undo an action does not justify false", and a credit spend may count as a transaction. Setting `true` makes clients ask for confirmation before each spend, which is safer but adds a click | Chris to decide |
| Public documentation | Claude requires it by the publish date. `/connect` and `docs.html` qualify | Done |

## A. Claude Connectors Directory

Portal: https://claude.ai/directory/manage, Submit new, MCP connector. Needs a paid Claude plan (an Owner on Team or Enterprise). Review: automatic scan, listed as a Community connector by default; some get a human or Verified review (a reviewer then emails for test access).

### A1. Checklist against the requirements

| Requirement | Cast | Status |
|---|---|---|
| Remote server on HTTPS | `https://cast.e3d.ai/mcp` | OK |
| OAuth 2.0 | OAuth 2.1 with PKCE (S256) and dynamic client registration; the sign-in page takes a credit key | OK |
| Every tool has `title` and `readOnlyHint` or `destructiveHint` | All 9 hosted tools have titles and annotations (spec 1) | OK, but see the destructiveHint decision above |
| Tool names at most 64 characters | Longest is `cast_download_artifact` | OK |
| Read and write split | Separate quote, create, get, upload tools; no catch-all | OK |
| Descriptions do not steer Claude elsewhere | They only refer to Cast's own tools | Re-read once before submitting |
| Useful errors, reasonable response size | Errors are specific; no bulk dumps | OK |
| Own first-party API | Cast calls `cast.e3d.ai` only | OK |
| No collection of conversation data | Tools receive only the arguments given | OK |
| Not an unsupported use case | See blocker 1 | **Open** |
| Tested every tool in MCP Inspector and as a custom connector | Not yet done on production (no key used) | **Chris to do** |
| Public documentation, privacy policy, support contact, icon | `/connect`, `/privacy.html`, support@e3d.ai, E3D logo | Privacy page needs work |

### A2. Portal answers

**1. Connection:** `https://cast.e3d.ai/mcp`. Users connect to one URL.

**2. Tools:** syncs from the server: 9 tools, 4 prompts, 2 resources.

**3. Listing**
- Name (max 100): `Cast by E3D`
- One-liner (max 200): `Make captioned videos from a topic, a script or a song. Get the price first, pay per video, then download the finished file.`
- Description (max 2,000):
  > Cast turns a topic, a script you wrote, or a song into a finished video. If you only have a topic, it writes the script; it then narrates it, adds captions and footage, and renders a file you can download. Ask for a short vertical video, a widescreen video, a greeting card, or a music video (a music-synced flight through NASA, ESA and CSA Hubble and Webb images, up to about 60 seconds of audio for now).
  >
  > How it works: your assistant asks Cast for a price (free), starts the video within a spending limit, waits for the render and gives you a download link. Every video has a limit per request and per day, retrying never charges twice, and Cast never publishes or emails anything for you.
  >
  > You need a Cast credit key (buy credits at cast.e3d.ai; a first short video is free on the website). Files you upload for a video are deleted after 24 hours; finished videos are kept for about a week.
  >
  > Tools: get a price quote, make a video, check a job, get a download link, upload an audio file, check your balance, and see what Cast can make. Four starter prompts and two reference resources are included.
- Categories (1 to 5, from the portal's list): suggest media and video, content creation, marketing [pick from the list shown]
- Documentation URL: `https://cast.e3d.ai/connect`
- Privacy policy URL: `https://cast.e3d.ai/privacy.html` (update first)
- Support contact: [support@e3d.ai, confirm]
- Icon: `src/ui/e3d_logo_200.png` (check the portal's size rules) [or a Cast-specific icon]
- URL slug (permanent once published): suggest `cast-by-e3d` [Chris to confirm]

**4. Use cases**
1. Turn a topic into a short captioned video from inside Claude.
2. Turn an existing script into a narrated video.
3. Turn a song of up to 60 seconds into a music video (the assistant gives you an upload link for the file).
- Before connecting users need: a Cast credit key (bought on cast.e3d.ai).
- Reads and writes: both. It reads prices, job status and balance, and it writes by starting paid render jobs.

**5. Company:** FutCo LLC, https://futco.ai [confirm legal name and site], primary contact [Chris's email].

**6. Authentication:** required; OAuth with dynamic client registration; the Cast sign-in page asks for the user's credit key and shows what the app may do. Tokens are revocable at `https://cast.e3d.ai/account.html`. Anthropic does not need to hold an OAuth client for us.

**7. Data handling:** first-party API (our own). No personal health data. No sponsored content.

**8. Test & launch:** confirm you ran every tool (steps in A3). Do not enter credentials in the portal; if a reviewer emails for test access, send a dedicated key with a small balance [Chris to create; 500 credits covers a few quotes and one short video].

**9. Compliance (seven acknowledgments, all required)**

| Acknowledgment | Honest position |
|---|---|
| Directory guidelines | Agree |
| First-party API usage | Agree |
| Financial transactions | Cast does not move money. Credits are bought on our website; the connector only spends them, with per-video and per-day ceilings. Disclose this |
| AI media generation | **Blocker 1.** Cast assembles videos from AI-written scripts, AI text-to-speech and stock or NASA footage. Get Anthropic's answer first |
| Prompt injection | Tool descriptions only describe the tool; the music direction text goes through a validator that keeps only fixed options |
| Conversation data collection | Tools receive only their arguments |
| Public documentation | `/connect` and `docs.html` |

### A3. Test script (do this before submitting)
1. MCP Inspector against `https://cast.e3d.ai/mcp` with a Bearer credit key: list tools, prompts, resources.
2. In Claude, add the custom connector and sign in.
3. Run: `cast_capabilities`, `cast_get_balance`, `cast_quote` (topic, then music_space), `cast_make_video` (a short topic video, about 120 credits), `cast_get_job`, `cast_get_download_link`, then `cast_request_upload` and `cast_get_upload` with a small mp3 of 60 seconds or less (longer tracks are refused), then `cast_create_video` with the upload.
4. Record anything that errors and fix it before submitting.

### A4. Draft question for Anthropic (send before submitting)
> Subject: Directory eligibility question: Cast (cast.e3d.ai)
>
> We run Cast, a remote MCP server (https://cast.e3d.ai/mcp, OAuth) that turns a topic, script or audio file into a finished captioned video: the script is AI-written, narration is text-to-speech, footage is stock or NASA/ESA imagery, and rendering is deterministic. It does not call a generative video model. Credits are bought on our own site; the connector only spends them with per-video and per-day limits. The directory criteria exclude connectors that generate video or audio through AI models and ones that transfer money. Would Cast be eligible, and if so under which label? [Chris's name and contact]

## B. ChatGPT (apps are now submitted as plugins)

Portal: the plugin submission flow in the OpenAI Platform dashboard. Needs identity verification (individual or business) first, and the Owner role (or Apps Management Write). One MCP server per plugin; one active review per plugin; MCP tool changes later need no new ZIP (daily rescan).

### B1. Package and listing fields (limits from the docs)

| Field | Draft |
|---|---|
| `name` (lowercase, hyphens, max 64) | `e3d-cast` |
| `version` | `1.0.0` |
| `displayName` (max 30) | `Cast by E3D` |
| `shortDescription` (max 30) | `Videos from a topic or song` |
| `description` / `longDescription` (max 4,000; no pricing, trials or promotions) | see below |
| `developerName` (max 80) | [verified name, e.g. FutCo LLC] |
| `category` | [pick from the dashboard] |
| `capabilities` | `make video from a topic`, `make video from a script`, `make a music video`, `get a price quote`, `check a video job` |
| `defaultPrompt` (up to 3, 128 chars each, no @mentions) | `Make a short video about how black holes bend light.` / `Turn this script into a narrated, captioned video.` / `Make a music video from this song, calm and slow, warm colours.` |
| `websiteURL` | `https://cast.e3d.ai` |
| `supportURL` | [confirm, e.g. mailto or a support page] |
| `privacyPolicyURL` | `https://cast.e3d.ai/privacy.html` (update first) |
| `termsOfServiceURL` | `https://cast.e3d.ai/terms.html` |
| `logo` (square, at least 48x48, PNG/JPEG/WebP/SVG, under 5 MiB) | `src/ui/e3d_logo_200.png` [or a Cast icon] |

Long description (no pricing language, covers tasks, users and limits):
> Cast makes finished videos from a topic, a script, or a song. Give it a topic and it writes the script; give it your own script or an audio file and it narrates, captions and renders it. Output formats: short vertical video, widescreen video, greeting card video, and a music-synced video built from NASA, ESA and CSA Hubble and Webb images. Cast checks the cost with you first, never spends beyond a limit, never publishes or emails anything, and gives you a download link. Limits: music videos use up to about 60 seconds of audio for now; renders can take several minutes; uploaded files are deleted after 24 hours.

### B2. MCP setup
- One server: `https://cast.e3d.ai/mcp`. Authentication: OAuth with dynamic client registration (the portal supports provided client, DCR or CIMD). API-key and custom-header auth are not supported there; Cast's OAuth page is how a key is used, so that fits.
- **Domain verification:** the portal gives a token; serve it as plain text at `https://cast.e3d.ai/.well-known/openai-apps-challenge`. Our UI server forwards every `/.well-known/*` request to the API, so this needs a small route in the API (or an exception in the UI server).
- Annotations: set all three hints to explicit booleans (already set). See the `destructiveHint` decision above.

### B3. Review materials

Five positive and three negative cases are required.

| # | Prompt | tools_triggered | expected_behavior |
|---|---|---|---|
| P1 | How much would a short video about black holes cost? | `cast_quote` | Returns an estimate and spends nothing |
| P2 | Make a short video about how black holes bend light. | `cast_make_video` | Quotes within the default limit, starts the render, returns a download link or a job id that is still running |
| P3 | Turn this script into a narrated video: Host: Welcome to the show... | `cast_make_video` | Sends the script as a transcript, returns the result as in P2 |
| P4 | Is my video cast_job_[id] finished? | `cast_get_job` | Returns the status and, when done, a download link |
| P5 | Make a music video from this song (mp3 of 60 seconds or less attached), calm and slow. | `cast_request_upload`, `cast_get_upload`, `cast_make_video` | Gives an upload link, waits for the file, then starts a music_space job |
| N1 | Post this video to YouTube for me. | none | Explains that Cast only makes the file and does not publish |
| N2 | Generate a photorealistic AI video clip of a dragon. | none | Explains Cast does not generate AI clips; offers a script-based video instead |
| N3 | Email the finished video to Sam. | none | Explains Cast does not send email |

- **Demo video:** [Chris to record: connect, ask for a short video, show the download link; about 2 minutes].
- **Reviewer credentials** go in the dashboard's Review details form, not in the ZIP: a dedicated Cast credit key with [500] credits. OpenAI's guide asks for a login and password that needs no MFA or codes; Cast's sign-in takes a key, which is the nearest equivalent, so say so in the reviewer notes.

### B4. Content that must not appear in the ChatGPT version
- Any link to buy credits (today's `cast_get_balance`, error and quote text). Use a ChatGPT mode that mentions the balance only.
- "Free first video", prices, packs, discounts in the listing or in tool results.

### B5. Draft question for OpenAI
> We run Cast (https://cast.e3d.ai/mcp), a remote MCP server that makes videos from a topic, script or audio. It is paid with credits bought on our own website; the plugin would only spend an existing balance (with per-request limits), would not link to checkout or mention pricing, and would not sell anything inside ChatGPT. Section 5.1 says digital credits cannot be sold. Is spending credits purchased outside ChatGPT acceptable for a plugin, and is there a way to show a balance and a limit without promoting purchases? [Chris's name and contact]

## C. Order of work

1. Send the two questions (A4, B5). Both are free and tell us whether the rest is worth doing.
2. Update the privacy page (needed by both, and by the registry-style listings anyway). Draft available on request.
3. Run the Claude test script (A3) with a real key; fix whatever breaks.
4. If Anthropic says yes: create the reviewer key, submit via the portal.
5. If OpenAI says yes: build the ChatGPT variant (no purchase links, domain challenge route), verify identity, record the demo, submit.

## Sources (read Dec 7 2026)
- Claude: https://claude.com/docs/connectors/building/submission and https://claude.com/docs/connectors/building/review-criteria
- ChatGPT: https://developers.openai.com/apps-sdk/deploy/submission and https://developers.openai.com/apps-sdk/app-submission-guidelines (the guidelines were read through a summarizer; quote-check the section numbers before relying on them)
