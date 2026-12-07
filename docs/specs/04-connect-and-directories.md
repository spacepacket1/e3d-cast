# Spec 4: Connect page and directory listings

Status: draft. Repo: e3d-cast (UI, `llms.txt`, server metadata) plus submissions from Chris's accounts. Effort 2-4 d of work, then review waits that are outside our control.

## Problem

Nobody can use Cast who does not already know it exists. Leonardo documents seven client installs on one page; we
document Claude only (`docs/mcp.md`), and `cast.e3d.ai` has no page aimed at "I use Claude/ChatGPT/Cursor, how do I add
this". We are in no MCP registry or connector directory.

## Goals

- One page, `https://cast.e3d.ai/connect`, with copy-paste setup for every major client and three example prompts.
- Listings in the places agent users look.
- Each listing points to the free first video (spec 2) so the first experience is not a paywall.

## Non-goals

No paid placement, no outreach campaign. Content marketing is separate.

## Design

### A. Connect page

Static page in `src/ui/` (add to `scripts/` build and `sitemap.xml`). Sections, each with a copy button:

- **Claude (web/desktop):** Settings -> Connectors -> Add custom connector -> `https://cast.e3d.ai/mcp`.
- **Claude Code:** `claude mcp add --transport http cast https://cast.e3d.ai/mcp`, then `/mcp` to sign in.
- **ChatGPT:** connector/app steps (confirm the current menu path when writing the page).
- **Cursor, VS Code / Copilot, Codex, Gemini CLI, Windsurf:** JSON or CLI snippets for the hosted URL; stdio fallback via
  `npx`. Verify each snippet by running it where possible; mark any that were not tested.
- **Credit key without OAuth:** `Authorization: Bearer ...` for clients that lack OAuth.
- Three example prompts: topic video, script to video, music video from an uploaded file. Each links to the finished
  sample in the gallery.
- A "Get a free first video" button (spec 2) and the price table.

The homepage gets a one-line "Works in Claude, ChatGPT and Cursor" strip linking here. `llms.txt` and the agent page
link to it. Add `<meta>` and Open Graph tags that describe the MCP use, so shared links preview well.

### B. Registry and directory submissions

Each item needs an account of Chris's, and each has review rules that change, so the requirements below are checked at
submission time, not assumed.

| Target | What to prepare |
|---|---|
| Official MCP registry | `server.json` in the repo; namespace verification through the GitHub org (`io.github.spacepacket1/...`); decide on npm package name for the stdio server |
| Claude connectors directory | Directory submission form: tool annotations (spec 1), privacy policy (exists, `privacy.html`), support contact, a test account or free key, example prompts |
| ChatGPT apps / connectors | OpenAI developer account, domain verification, tool annotations, privacy policy URL, test credentials; plan for review time |
| Smithery, Glama, PulseMCP, mcp.so | Free listings, mostly metadata and the GitHub repo URL |
| `awesome-mcp-servers` and similar lists | A short pull request with a one-line description |
| Cursor and VS Code install links | Deep links (`cursor://...`, `vscode:mcp/install?...`) on the connect page |

Publish the stdio server to npm (`@e3d/cast-mcp` or similar) so `npx -y @e3d/cast-mcp` replaces the GitHub-hosted `npx`
install and appears in package search. Needs an npm account and a decision on the package name.

### C. Discovery metadata we control

- Keep `/.well-known/agent-capabilities.json`, `llms.txt` and OpenAPI current (they already exist) and add the MCP URL
  to each.
- Add an MCP server card or manifest if the current MCP spec defines one; check at implementation time.
- A short README badge row and "Use from Claude / ChatGPT" section in the `e3d-cast` repo README.

## Launch checklist (after specs 1-3 are live)

1. Run the connect page snippets from clean clients and record which were verified.
2. Capture three real example sessions (a topic video, an uploaded music video, a script to video) for the page and the
   listing screenshots.
3. Submit to the registry, the Claude and ChatGPT directories, then the free directories.
4. Track in `docs/specs/launch-log.md`: date, target, status, review feedback.

## Success measures (what to watch, set once there is a baseline)

Connector installs (OAuth grants created, visible in the oauth store), welcome grants claimed, grant-to-purchase rate,
first video completed rate. None of this needs analytics beyond what the servers already log.

## Risks

- Directory review rejections for missing policies or unclear data handling: the privacy page must state what is stored
  (credit key encrypted, uploads deleted after the job, artifact retention).
- Listings describe features that change: keep the description generic and link to the live docs.

## Open questions

- Accounts and support email (README decision 4).
- npm package name and scope.
