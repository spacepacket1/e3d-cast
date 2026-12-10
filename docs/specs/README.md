# Cast growth specs (Dec 2026)

Context: Cast has no customers; the main problems are awareness and ease of use. Leonardo.Ai's MCP v2 launched with
millions of users behind it. We do not compete on generative models. Cast is the finishing layer: audio, a script or
a topic in, a finished captioned video out, quoted first and paid per video.

Status: **specs only, nothing implemented.** Estimates are rough engineer-days.

| # | Spec | Repo(s) touched | Effort |
|---|---|---|---|
| 1 | [One-call video tool, MCP prompts and tool polish](01-mcp-one-call-and-prompts.md) | e3d-cast | 1-2 d |
| 2 | [A real free first video, no signup](02-free-first-video.md) | e3d-crypto (API), e3d-cast (UI) | 3-4 d |
| 3 | [Upload link for chat attachments](03-hosted-upload-link.md) | e3d-cast, e3d-crypto | 2-3 d |
| 4 | [Connect page and directory listings](04-connect-and-directories.md) | e3d-cast | 2-4 d (plus review waits) |
| 5 | [Your own clips as the backdrop](05-your-clips.md) | e3d-cast, e3d-pod2vid, e3d-crypto | 4-6 d |

## Order and why

1. **Spec 1 first.** Directory reviews judge tool descriptions, annotations and prompts, and it is the cheapest win.
2. **Spec 3 next.** It removes the biggest hosted-MCP limitation (no chat attachments), and spec 4's example prompts
   depend on it.
3. **Spec 2 in parallel with 3.** It touches the API and carries the only real cost and abuse risk, so it gets the most
   review.
4. **Spec 4 last, as the launch.** Submit once 1-3 are live so the listings describe the real product.

## Decisions needed from Chris (collected from the specs)

1. ~~Spec 1: default `max_credits`?~~ **Decided (Dec 7): optional, default 200 for `short`/`transcript_short`, 400 for other presets, never above the hard ceiling.** `cast_create_video` stays strict.
2. Spec 2: welcome grant size and daily cap (proposed: 150 credits = one short, 50 grants a day), and CAPTCHA provider
   (proposed: Cloudflare Turnstile, since the site is already behind Cloudflare).
3. Spec 3: upload size limit for hosted (proposed: 80 MB, same as the local tool).
4. Spec 4: which accounts to submit from (GitHub org `spacepacket1`, an OpenAI developer account, an Anthropic
   connector-directory account) and a support email for the listings.

## Rules for the implementation phase

- Work on branches; e3d-crypto and e3d-pod2vid go through PRs. Nothing deploys to production without a go-ahead.
- No test spends real credits: use the stub-API tests (`npm test`) and the local stack/MCP driver used for the music
  video work. Any production check uses free quote calls only unless approved.
- Every new tool or endpoint gets tests, and the docs (`docs/mcp.md`, `llms.txt`, OpenAPI) are updated in the same PR.
