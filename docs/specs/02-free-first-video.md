# Spec 2: A real free first video, no signup

Status: draft. Repos: e3d-crypto (`server/pod2vidRoutes.js`, key and promo services), e3d-cast (UI, MCP). Effort 3-4 d.

## Problem

The free tier today is not a real render. `createSubmittedJob` forces `effectiveDryRun = true` for `tier === 'free'`,
so a visitor sees a placeholder, not their own video. The "try free" path also assumes a credit key. A first-time
visitor, or an agent trying Cast, has to buy credits ($9) before seeing the product work. That is the main conversion
barrier for a product with no reputation.

## Goals

- A visitor types a topic on the homepage and gets a real, watermarked video in a few minutes with no account and no
  card.
- The same grant works from an agent: a welcome key can be pasted into the MCP connector.
- Worst-case cost per day is a known, small, configurable number.

## Non-goals

No free music videos (they are slow on the shared box), no free long-form, no recurring free allowance. This is one
real taste, then a purchase.

## Design

### Welcome grant

`POST /api/cast/welcome` (public) mints a normal credit key with a one-time **welcome grant** and returns
`{ creditKey, credits, limits, expiresAt }`.

- Grant: 150 credits, enough for one `transcript_short` or `short` render. Configurable: `CAST_WELCOME_CREDITS`.
- Key expires after 7 days. Credits are usable only for presets in `CAST_WELCOME_PRESETS` (default `transcript_short`,
  `short`), max output 45 s (the free tier limit), watermark kept, no publishing, no IPFS. Enforced server-side in the
  same place tiers are resolved, not in the UI.
- It is a real render: `tier` resolves to a new `welcome` tier with `dryRun` not forced.

### Abuse controls (required, the main risk)

- Cloudflare Turnstile token verified server-side on the request.
- At most one grant per IP per 24 h and one per browser fingerprint cookie (soft check), counted in the existing store.
- A global daily cap `CAST_WELCOME_DAILY_MAX` (default 50). When reached the endpoint returns `429 WELCOME_CAP` and the UI
  falls back to "buy the $9 Starter pack" with the existing sample.
- Worst case spend per day is `daily_max x real_cost_per_short`. Measure real cost per short before launch (TTS +
  Claude + stock) and record it in the spec's final numbers. Alert (log line the existing monitor can grep) at 80% of
  the cap.
- Topic inputs only (`prompt` kind) for the welcome tier at first. Uploaded audio brings AssemblyAI cost and larger
  abuse surface, so it stays paid.
- The prompt-injection posture is unchanged: free-text goes through the existing script-writing path.

### UI

Homepage hero: one text box, "What should your video be about?", a Make my video button, and three example topics.
Flow: Turnstile (invisible) -> `/welcome` -> create job with the returned key -> progress state with a time estimate ->
result page with the video, the download, a "Buy credits to remove the watermark" button, and "Use this from Claude or
ChatGPT" linking to the connect page (spec 4). The key is stored in `localStorage` as the current session key so the
rest of the app (account page, gallery) works for them, and is also shown once so an agent user can copy it.

### MCP

`cast_capabilities` advertises the welcome offer. Hosted OAuth sign-in page gets a "Get a free first video" link that
calls the same endpoint and fills the key field.

## Data and security

- Store: `welcome_claims` records (ip hash, cookie id hash, key hash, created). Hash IPs with the existing salted hash
  helper, keep 30 days.
- No email collected in this phase. (Optional later: ask for an email on the result page to send the link.)
- Keys minted this way are indistinguishable from other keys except the `welcome` tier flag, so refunds, revocation and
  the account page work unchanged.

## Edge cases

- Render fails: the existing automatic refund returns the grant credits; the key stays valid until expiry.
- Visitor refreshes: the job id is kept in `localStorage`; the page resumes polling.
- Cap or CAPTCHA unavailable: degrade to the current sample flow, never to an uncapped path.

## Tests

- API: grant limits per IP/cookie, daily cap, tier restrictions (preset, length, watermark, no publish), expiry, refund
  on failure, Turnstile failure.
- UI (headless Chrome, as for the music video): hero flow with a stub API.
- Cost check: render one `short` locally and one on a throwaway production run **only with approval**.

## Acceptance

A new browser with no key reaches a playable watermarked video from one text box. After 50 grants in a day the 51st
sees the fallback.

## Open questions

- Grant size and daily cap (README decision 2).
- Whether free renders should queue behind paid ones (proposed yes: lower priority in the worker).
