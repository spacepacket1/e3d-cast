# Cast Deployment

This phase covers the production deployment assets for `cast.e3d.ai`: PM2 process definitions, Nginx site config, smoke verification, and rollback notes.

## Production shape

- `cast-ui` runs the Node UI/static server on `127.0.0.1:3200`
- `cast-worker` polls the job queue and dispatches render work
- Nginx terminates TLS for `cast.e3d.ai`
- Nginx proxies `/api/cast/*`, `/api/payments/*`, `/openapi/*`, `/llms.txt`, and `/.well-known/agent-capabilities.json` to the Spacepacket API on `127.0.0.1:3000`
- Nginx proxies `/` to the UI server on `127.0.0.1:3200`

## Files added for deployment

- PM2 app definitions: [ecosystem.config.js](ecosystem.config.js)
- Nginx template: [deploy/nginx/cast.e3d.ai.conf](deploy/nginx/cast.e3d.ai.conf)
- Smoke test runner: [scripts/smoke-deploy.js](scripts/smoke-deploy.js)

## Expected environment

Minimum production values:

```bash
CAST_PUBLIC_BASE_URL=https://cast.e3d.ai
CAST_STORAGE_DIR=/var/lib/e3d-pod2vid
CAST_GET_E3D_URL=https://e3d.ai/token
CAST_UI_PORT=3200
SPACEPACKET_API_URL=http://127.0.0.1:3000
SPACEPACKET_SERVICE_BEARER_TOKEN=...
```

The rest of the render/payment environment remains in `.env` or the PM2 environment as established by earlier phases.

### Stripe card payments (Spacepacket)

Card checkout is implemented on the Spacepacket API (not Cast UI). Set these on the **spacepacket** process:

```bash
STRIPE_SECRET_KEY=sk_live_...   # or sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
# defaults already point at cast.e3d.ai:
# STRIPE_SUCCESS_URL=https://cast.e3d.ai/?stripe_session_id={CHECKOUT_SESSION_ID}
# STRIPE_CANCEL_URL=https://cast.e3d.ai/?stripe_cancelled=1
# The Cast UI server redirects both of these to /studio (keeping the query string), so the defaults keep working;
# they can be changed to /studio directly later.
```

Webhook endpoint (Dashboard or CLI):

`https://cast.e3d.ai/api/payments/stripe/webhook`  
(event: `checkout.session.completed` — already covered by `location /api/payments/`)

Details: `spacepacket/docs/cast-stripe-payments.md`

## Deploy steps

1. Build the UI: `npm run build`
2. Ensure the production `.env` contains the required service values
3. Start or reload PM2:
   - `pm2 start ecosystem.config.js --only cast-ui,cast-worker`
   - `pm2 save`
4. Install the Nginx site template:
   - copy `deploy/nginx/cast.e3d.ai.conf` into `/etc/nginx/sites-available/`
   - symlink it into `/etc/nginx/sites-enabled/`
   - test and reload: `nginx -t && systemctl reload nginx`
5. Confirm TLS cert paths match the host

## Verification

Local repo verification:

```bash
npm test
npm run build
```

Production smoke verification:

```bash
npm run smoke:deploy
```

Optional paid dry-run submission check:

```bash
CREDIT_KEY=... npm run smoke:deploy
```

What the smoke runner checks:

- HTTPS UI home is reachable
- the production UI exposes the `Get E3D` path
- `/ui-api/config` resolves `https://e3d.ai/token`
- `/api/cast/health` returns `{"status":"healthy"}`
- `/api/cast/capabilities` is reachable
- `/openapi/e3d-cast.yaml` is reachable through the production proxy
- `/llms.txt` is reachable through the production proxy
- `/.well-known/agent-capabilities.json` is reachable and points back to the production OpenAPI URL
- with a credit key present, a transcript-based paid dry-run can be submitted end to end

Post-deploy operator checks:

- open `https://cast.e3d.ai` in a browser and confirm the home page and the `/studio` workspace load over HTTPS without mixed-content warnings
- submit a paid dry-run from the production UI once a valid credit key is available
- confirm the top-right `Get E3D` button opens `https://e3d.ai/token`
- confirm uploads larger than the service limit fail at the application layer, not at Nginx below `500m`

## Upload and proxy notes

- Nginx `client_max_body_size` is set to `500m` to match the deployment requirement
- proxy timeouts are set to `1200s` to avoid cutting off slow artifact or upload operations
- API proxying is kept explicit rather than broad so the UI remains isolated from the backend routes

## Rollback

If the deployment regresses:

1. Restore the last known-good PM2 release or checkout for this repo
2. Rebuild the UI if the previous release requires it
3. Reload PM2: `pm2 reload ecosystem.config.js --only cast-ui,cast-worker`
4. Restore the previous Nginx site file if this phase changed it
5. Reload Nginx: `nginx -t && systemctl reload nginx`
6. Re-run `npm run smoke:deploy` and confirm `/api/cast/health`

If the UI is bad but the API is healthy, the fastest rollback is usually to restore the previous repo release and reload only `cast-ui`.

## Free first video (welcome grant)

The homepage "Make your first video free" box mints a one-time, restricted credit key through the API
(`POST /api/cast/welcome`, code in e3d-crypto `server/castWelcome.js`). It is **off** until the API service is configured:

| Variable (API service, `spacepacket.service`) | Default | |
|---|---|---|
| `CAST_WELCOME_ENABLED` | off | `1` turns the offer on |
| `CAST_TURNSTILE_SECRET` / `CAST_TURNSTILE_SITE_KEY` | none | Cloudflare Turnstile keys. Without the secret the endpoint refuses to grant anything. |
| `CAST_WELCOME_CREDITS` | 150 | credits per grant (one short costs about 120) |
| `CAST_WELCOME_DAILY_MAX` | 50 | global cap on grants in any rolling 24 h; the worst-case daily spend is this times the cost of one render |
| `CAST_WELCOME_EXPIRY_DAYS` | 7 | how long the key works |
| `CAST_WELCOME_PRESETS` | `transcript_short,short` | presets a welcome key may use |
| `CAST_WELCOME_IP_HEADER` | `cf-connecting-ip` | header carrying the real client IP (falls back to `X-Real-IP`) |
| `CAST_WELCOME_ALLOW_NO_CAPTCHA` | unset | `1` skips Turnstile for local development only; ignored when `NODE_ENV=production` |

Welcome keys are pinned to a watermarked `welcome` tier: topic or short script input only, no publishing, IPFS, card
email, revisions or webhooks. The worker (`src/worker/index.js`) renders that tier with the watermark. A log line
`[cast-welcome] cap alert` appears at 80% of the daily cap. Claims are stored (hashed IP and cookie, no raw IPs or keys)
in `<CAST_STORAGE_DIR>/welcome/claims.json`.
