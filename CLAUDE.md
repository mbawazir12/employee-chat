# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

- `npm install` — install dependencies
- `npm start` — run locally on `PORT` (default 3001). Uses `node --env-file=.env`, so `.env` must exist.
- No test suite, linter, or build step is configured.

## What this is

A thin auth-gating edge that sits in front of an n8n self-service AI agent workflow. Its whole job: require a Logto-authenticated user before opening a streaming pipe to the n8n webhook. Structurally identical to the sibling `HR Entry` project — same auth chain, same Vercel wiring, same n8n handoff pattern — but it forwards a JSON chat message and *streams* n8n's response back to the browser instead of doing a single-shot multipart upload.

## Architecture

Everything is in [server.js](server.js).

- **Single Express app, dual runtime.** [server.js](server.js) exports `app` and only calls `app.listen()` when `process.env.VERCEL` is unset. On Vercel, [api/index.js](api/index.js) re-exports the app; [vercel.json](vercel.json) rewrites every path to `/api` and bundles `public/**` into the function. Don't add a second entry point.
- **Sessions live in the cookie.** `cookie-session` is used because Vercel functions are stateless — an in-memory store would drop Logto's PKCE state between invocations, breaking the sign-in callback. Logto's `@logto/express` storage only reads/writes string keys on `req.session`, which cookie-session supports transparently. `app.set('trust proxy', 1)` is required for `Secure` cookies behind Vercel.
- **Auth chain order on `/chat`.** `withLogto → requireAuth → express.json() → handler`. Auth runs before body parse so unauth'd bodies aren't parsed. Body limit is 32 KB (a chat message doesn't need more).
- **Trust boundary for identity.** `req.username` is derived from `req.user.userInfo.username` (or `claims.sub`), never from the client body. The Logto ID token in `req.session.idToken` is forwarded to n8n as `Authorization: Bearer <jwt>` so n8n can verify it against Logto's JWKS instead of trusting a client-supplied name.
- **n8n contract (don't change without updating the workflow).** `POST N8N_WEBHOOK_URL`, `Content-Type: application/json`, body `{ message, sessionId }`, headers `x-edge-secret: <EDGE_SHARED_SECRET>` and `Authorization: Bearer <idToken>`. n8n's Webhook node must be set to "Streaming" response mode. n8n rejections are surfaced as HTTP 502 with `upstreamStatus` + `detail` — the frontend renders the detail so we don't lose signal.
- **Streaming pass-through.** [server.js](server.js) reads from `upstream.body.getReader()` and writes chunks to `res.write()` — no reformatting, so whatever n8n emits (plain text, NDJSON, SSE) reaches the browser byte-for-byte. `res.flushHeaders()` + `X-Accel-Buffering: no` prevent Vercel or any proxy from buffering the whole response. The frontend reads via `fetch().then(r => r.body.getReader())` and appends chunks to the current agent bubble.
- **Session key for the AI's memory.** The browser generates a UUID once per tab, stores it in `sessionStorage` under `chatSessionId`, and sends it in every `/chat` request. "New chat" regenerates it. This keys n8n's memory node so the AI remembers *this chat only* — not a permanent per-user history. Closing the tab clears it too.
- **Static frontend is same-origin.** [public/index.html](public/index.html) is served by `express.static(path.join(__dirname, 'public'))` (absolute path so the CWD on Vercel doesn't matter), and `includeFiles: "public/**"` in [vercel.json](vercel.json) bundles it into the function.

## External dependencies you can't change from code

- **Logto redirect URIs are configured in the Logto admin console.** Both `<BASE_URL>/logto/sign-in-callback` and the matching post-sign-out URI must be registered against the app whose `client_id` matches `LOGTO_APP_ID`. This project shares a Logto app with the HR Entry project — add this app's Vercel URL to that app's redirect list.
- **`N8N_WEBHOOK_URL` must enforce `x-edge-secret`.** This server assumes the webhook rejects requests without the matching header; without that check, the auth gate is bypassable.
- **n8n's JWT credential must be configured for the Logto ID token's actual signing algorithm.** Ours signs with **ES384** (an EC key on P-384; check `alg` in `${LOGTO_ENDPOINT}oidc/jwks` if in doubt), verified via JWKS URL. Configuring n8n for HS256 or RS256 will return 403 `invalid algorithm`.

## Required env vars

`LOGTO_ENDPOINT`, `LOGTO_APP_ID`, `LOGTO_APP_SECRET`, `BASE_URL`, `COOKIE_SECRET`, `N8N_WEBHOOK_URL`, `EDGE_SHARED_SECRET`. `NODE_ENV=production` enables `Secure` cookies. `PORT` defaults to 3001 (leaves 3000 free for the HR Entry sibling). On Vercel, `VERCEL` is set automatically and suppresses `app.listen()`.

## Sibling project

See `../HR Entry/` for the upload-focused counterpart. Same auth foundation; do not fork one to fix a bug in the other blindly — the /chat streaming path and /upload multipart path have diverged deliberately.

## Known gotchas

Documented in [PITFALLS.md](PITFALLS.md). Every one of those bit us at least once — read before you spend an afternoon debugging.
