# Launch log

Nothing below has been submitted. Each item needs an account of Chris's and is an outward-facing action, so it waits for a go-ahead.

| Target | Prepared | Needs from Chris | Status |
|---|---|---|---|
| Connect page `/connect` | Built (PR feat/connect-page), in sitemap and nav | Merge and deploy | Not live |
| Official MCP registry | `server.json` validated with `mcp-publisher validate` (the registry accepted it) | `mcp-publisher login github` as the `spacepacket1` owner, then `mcp-publisher publish`; the registry may ask to verify the `io.github.spacepacket1` namespace | Not published |
| npm package for the stdio server | Not prepared | Package name and npm login; then add a `packages` entry to `server.json` | Not started |
| Claude connectors directory | Tool titles and annotations, privacy page, example prompts (spec 1) | Directory submission from an Anthropic account, support email, a test key. Check the current requirements first | Not submitted |
| ChatGPT apps / connectors | Same as above | OpenAI developer account, domain verification, test credentials. Check the current requirements first | Not submitted |
| Smithery, Glama, PulseMCP, mcp.so | Repo and `server.json` | Accounts or GitHub sign-in | Not submitted |
| `awesome-mcp-servers` and similar lists | One-line description: "Cast: make captioned videos from a topic, script or song; quote first, pay per video" | Pull request from Chris's GitHub | Not submitted |
| `llms.txt`, `agent-capabilities.json`, OpenAPI | Served by the e3d-crypto API, not this repo: add the MCP URL and `/connect` there | A small e3d-crypto change | Not done |
| Turnstile for the free first video (spec 2) | Code expects `CAST_TURNSTILE_SECRET` (API) and a site key (UI) | A Turnstile widget for `cast.e3d.ai`. The Cloudflare token in `~/.config/e3d-pilot` is zone-scoped and gets "Authentication error" on account-level Turnstile, so it needs the dashboard, or a token with Account > Turnstile > Edit | Not created |

## Snippet verification

| Client | How it was checked |
|---|---|
| Hosted endpoint | `POST https://cast.e3d.ai/mcp` without a token returns 401 with an OAuth `resource_metadata` challenge (checked Dec 7). The full OAuth flow is covered by `test/oauth-mcp.test.js` against stubs |
| Claude web/desktop, Claude Code | Taken from `docs/mcp.md`; not re-run in a clean client |
| Cursor, VS Code, Codex, Copilot CLI | Written from each client's documented config format and Leonardo's published setup pattern; **not run in those clients** |
| ChatGPT | No steps written; the page tells users to look for "custom connector" |

Run each snippet from a clean client before announcing, and fix this table.
