# Launch log

Nothing below has been submitted to a directory yet, except the official registry. Each item needs an account of Chris's and is an outward-facing action, so it waits for a go-ahead.

| Target | Prepared | Needs from Chris | Status |
|---|---|---|---|
| Connect page `/connect` | Built, in sitemap and nav | Nothing | Live since Dec 7 2026 |
| Official MCP registry | `server.json` validated and published | Nothing. To change it later, bump `version` in `server.json` and run `mcp-publisher publish` | **Published Dec 7 2026** as `io.github.spacepacket1/e3d-cast` 1.0.0, status active (checked at `registry.modelcontextprotocol.io/v0/servers?search=e3d-cast`) |
| npm package for the stdio server | Not prepared | Package name and npm login; then add a `packages` entry to `server.json` | Not started |
| Claude connectors directory | Tool titles and annotations, privacy page, example prompts (spec 1) | Directory submission from an Anthropic account, support email, a test key. Check the current requirements first | **Portal draft in progress (Dec 7 2026), not submitted.** Steps through Data handling filled in. Compliance box "does not use AI models to generate images, video, or audio" is deliberately unticked: Cast's narration is AI text-to-speech. Eligibility question emailed Dec 7 to `mcp-review@anthropic.com` (from `spacepacket@gmail.com`); auto-acknowledged as ticket **#164322660**, no human answer yet. Do not submit until answered |
| ChatGPT apps / connectors | Same as above | OpenAI developer account, domain verification, test credentials. Check the current requirements first | Not submitted |
| Smithery, Glama, PulseMCP, mcp.so | Repo and `server.json` | Accounts or GitHub sign-in | Not submitted |
| `awesome-mcp-servers` and similar lists | One-line description: "Cast: make captioned videos from a topic, script or song; quote first, pay per video" | Pull request from Chris's GitHub | Not submitted |
| `llms.txt`, `agent-capabilities.json`, OpenAPI | Served by the e3d-crypto API, not this repo: add the MCP URL and `/connect` there | A small e3d-crypto change | Not done |
| Turnstile for the free first video (spec 2) | Code expects `CAST_TURNSTILE_SECRET` (API) and a site key (UI) | A Turnstile widget for `cast.e3d.ai`. The Cloudflare token in `~/.config/e3d-pilot` is zone-scoped and gets "Authentication error" on account-level Turnstile, so it needs the dashboard, or a token with Account > Turnstile > Edit | Created by Chris in the Cloudflare dashboard; keys are in the prod API env (Dec 7 2026). First real grant by a human in a browser not yet confirmed |

## Snippet verification

| Client | How it was checked |
|---|---|
| Hosted endpoint | `POST https://cast.e3d.ai/mcp` without a token returns 401 with an OAuth `resource_metadata` challenge (checked Dec 7). The full OAuth flow is covered by `test/oauth-mcp.test.js` against stubs |
| Claude web/desktop, Claude Code | Taken from `docs/mcp.md`; not re-run in a clean client |
| Cursor, VS Code, Codex, Copilot CLI | Written from each client's documented config format and Leonardo's published setup pattern; **not run in those clients** |
| ChatGPT | No steps written; the page tells users to look for "custom connector" |

Run each snippet from a clean client before announcing, and fix this table.

## Test run and policy fixes (Dec 7 2026)

- Nine-tool test run by Chris in a Claude Code session with the hosted connector: all steps passed after fixes (606 credits; the one failed music job was refunded). It was not run in claude.ai.
- Found and fixed: a music track over 60 seconds failed with "Worker exited with code 1"; it now fails with the real reason (e3d-cast #10, e3d-pod2vid #6). Track length is only checked at render start for tracks given by URL (uploads are refused at quote time).
- Tool descriptions and server instructions rewritten to be declarative, with no instructions to the model or references to other tools, to satisfy the directory's compliance box (e3d-cast #12). Tool-result text still suggests next steps.
- Open: `cast_capabilities` does not list `prompt` and `card` inputs (fix in the MCP, being done in a separate session).
- Reviewer test script and use case 3 say music tracks must be 60 seconds or less (#11).

## Studio page (Dec 10 2026)

- The video-creation workspace moved off the home page to its own app page, `/studio` (left action panel: Input, Visuals, Style, Review, My videos, Credits; sticky quote and Create video bar). Reason: the "My own clips" option was buried about 1500px down the home page and hidden without a paid key, and the single long form felt complicated.
- "My own clips" is now always listed under Visuals. With no key, or only the free first-video key, it shows as locked ("Needs credits") with a button to the Credits section; uploads stay off in that state.
- `#workspace` links now redirect to `/studio`. Stripe Checkout still returns to `/?stripe_session_id=...`; the UI server redirects that to `/studio` with the query string. The Stripe success and cancel URLs are set in the e3d-crypto API env, outside this repo, and can be switched to `/studio` there later.

## Studio input mix-up: wormhole video from a pre-filled topic (Dec 10 2026)

- Incident: the owner pasted a workout script into the Style description box, not the Input step. The Input step opened in "AI Prompt" mode with the topic box pre-filled ("Interview a time traveller about wormhole physics"), so AI wrote a wormhole interview from that topic and 138 credits were charged. His clips also carried file-name labels (IMG_2661...), so matching was just in order, and one file was uploaded twice.
- Fixes (branch `fix/studio-input-clips-ux`): the AI topic, card topic and script boxes start empty (the example text is placeholder only; old saved copies are cleared on load); tabs renamed in plain words ("Write my script", "AI writes it from a topic", "Use my audio", "Video card"); a "What will be made" summary at the top of Review and in the sticky bar's aria-label; a hint with a one-click switch when script text exists while AI mode is selected; Create video asks for confirmation in that case; blocked submits point to the Input step; clips show a playable preview and start with an empty label (the server falls back to "Clip N"), with a nudge to name them; duplicate files are skipped with "X is already added."
- Not covered: no refund was made here; real upload and job creation were not re-run (browser checks used stubbed API responses).
