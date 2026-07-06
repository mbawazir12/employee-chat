# Pitfalls

Things that broke while wiring up the auth gate + Vercel deployment + n8n handoff, and how each was fixed. Ordered roughly by when we hit them. Copied from the sibling HR Entry project — every entry applies here too, so read before you spend an afternoon debugging.

---

## 1. `express-session deprecated req.secret; provide secret option`

**Symptom.** Deprecation warning on `npm start` even though `session({ secret: COOKIE_SECRET })` was set correctly.

**Cause.** `.env` was never loaded, so `COOKIE_SECRET` was `undefined` at runtime. `express-session` then fell back to looking for `req.secret`, which triggered the deprecation.

**Fix.** Load `.env` via Node's built-in flag (Node 20+ — no `dotenv` package needed):

```json
// package.json
"scripts": { "start": "node --env-file=.env server.js" }
```

---

## 2. Logto `LogtoClientError: Sign-in session not found` (`sign_in_session.not_found`)

**Symptom.** Sign-in redirected to Logto fine, but the `/logto/sign-in-callback` request threw this error.

**Cause.** The Logto SDK stores PKCE state (code verifier, `state`) in `req.session` at the start of sign-in, then reads it back in the callback. Between those two requests the state has to survive:
- Server restarts (in dev)
- Different serverless function instances (on Vercel)

The default `MemoryStore` from `express-session` can't survive either — a restart wipes it, and Vercel's cold instances each have their own empty memory.

**Fix.** Swap to a session mechanism that doesn't rely on server-side memory. We evaluated two:
- **Redis via `connect-redis`** — works but adds an external dependency (Upstash / Vercel KV / self-hosted).
- **`cookie-session`** — the session payload is signed into the cookie itself. No server-side storage at all. This is what we shipped.

Compatible with `@logto/express` because Logto's storage adapter only calls `req.session[key] = value` and `req.session[key]` (verified in [`node_modules/@logto/express/lib/storage.js`](node_modules/@logto/express/lib/storage.js)). No `session.save()` / `session.destroy()` calls that would break under `cookie-session`.

---

## 3. `connect-redis` v7 default vs. named export

**Symptom.** `SyntaxError: The requested module 'connect-redis' does not provide an export named 'RedisStore'`.

**Cause.** `connect-redis` v7 exports `RedisStore` as the **default** export. v8+ switched to a named export.

**Fix.** For v7:

```js
import RedisStore from 'connect-redis';   // v7 (default export)
// not: import { RedisStore } from 'connect-redis';  // v8+
```

Ended up moot after switching to `cookie-session`, but worth noting.

---

## 4. GitHub push denied: wrong cached credentials in Windows Credential Manager

**Symptom.** `git push` returned 403, referencing a completely different GitHub account.

**Cause.** Windows Credential Manager had cached credentials for the wrong GitHub account. Git was silently using them.

**Fix.** Clear the cached credential so git re-prompts on next push:

```powershell
cmdkey /delete:LegacyGeneric:target=git:https://github.com
```

Then `git push` — Windows opens a login prompt for the right account.

Alternative: set the local git identity so commits are attributed correctly:

```bash
git config user.name  "mbawazir12"
git config user.email "mohaabdullah611@gmail.com"
```

---

## 5. `Cannot GET /` on Vercel (but works locally)

**Symptom.** The root URL returned Express's default 404 on Vercel, while locally `/` served the frontend fine.

**Cause.** Two things stacked:
- `express.static('public')` uses a CWD-relative path. On Vercel serverless the CWD isn't the project root, so the lookup misses.
- Even with the path fixed, Vercel's bundler doesn't auto-include arbitrary files — the `public/` folder wasn't in the deployed function.

**Fix.** Two changes:

```js
// server.js
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(__dirname, 'public')));
```

```json
// vercel.json
{
  "functions": {
    "api/index.js": { "includeFiles": "public/**" }
  },
  "rewrites": [{ "source": "/(.*)", "destination": "/api" }]
}
```

`includeFiles` tells Vercel to bundle `public/**` alongside the function so `express.static` finds it at runtime.

---

## 6. Logto `oidc.invalid_redirect_uri` — `redirect_uris must contain members`

**Symptom.** Clicking "Sign in" bounced to Logto and immediately returned this error.

**Cause.** Not a URI *mismatch* — the message literally means the `redirect_uris` array on the Logto app is **empty**. Redirect URIs weren't saved on the specific app whose `client_id` matched `LOGTO_APP_ID` on Vercel.

**Fix.**
1. Confirm the `client_id` in the failing OAuth URL matches the app you're editing in Logto admin.
2. Add `https://<your-domain>/logto/sign-in-callback` under Redirect URIs.
3. Add `https://<your-domain>/` under Post sign-out redirect URIs.
4. **Click "Save changes"** — the Logto admin UI doesn't autosave.

Since this project shares a Logto app with the HR Entry project, *both* domains must be present in that single app's redirect list.

---

## 7. Vercel didn't auto-deploy after pushing to `main`

**Symptom.** Pushed a fix; latest deployment on Vercel was still 15 min old.

**Cause.** Auto-deploy setup wasn't picking up commits — could be the git integration disconnected, wrong production branch, ignored build step, or GitHub webhook to Vercel failing.

**Fix.** For immediate unblock: dashboard → Deployments → `⋯` on the latest deploy → **Redeploy** (uncheck build cache). Then investigate: Settings → Git (repo + production branch), Settings → Ignored Build Step, GitHub → repo Settings → Webhooks (look for the Vercel webhook and check recent delivery status).

---

## 8. n8n webhook returned 403 `invalid algorithm` when forwarding the Logto ID token

**Symptom.** The upstream call returned 502 with `upstream 403: invalid algorithm` from n8n.

**Cause.** n8n's JWT credential was configured to accept **HS256** or **RS256** only. Logto's JWKS at `https://nexus-auth.almunajemfoods.com/oidc/jwks` publishes an **EC key on curve P-384 with `alg: ES384`** — Logto signs ID tokens with **ES384** (ECDSA, not RSA, not HMAC). n8n's verifier rejected the token before even checking the signature, because the algorithm wasn't in its allowlist.

**Fix.** On the n8n JWT credential:
- **Algorithm**: `ES384`
- **Verification method**: JWKS URI
- **JWKs URL**: `https://nexus-auth.almunajemfoods.com/oidc/jwks`
- **Issuer**: `https://nexus-auth.almunajemfoods.com/oidc`
- **Audience**: your `LOGTO_APP_ID`

No edge-server change needed — Logto's default signing algorithm depends on the tenant's key type; ours happens to be P-384. Check your own tenant's JWKS if you fork this: the `alg` field there is authoritative.

---

## 9. Streaming pass-through gotchas on Vercel

**Symptom** (anticipated, flagging up-front): the client sees the whole agent reply arrive at once at the very end, instead of tokens appearing progressively. Or the response never starts flushing.

**Cause.** Two intermediaries can buffer streaming responses:
- Node/Express won't send response bytes until headers are committed — until `res.flushHeaders()` runs, everything queues.
- Vercel's edge network / any nginx-style proxy will buffer if the response doesn't explicitly opt out.

**Fix.** In [server.js](server.js) on the `/chat` route, before the first `res.write()`:

```js
res.status(200);
res.setHeader('Content-Type', upstream.headers.get('content-type') ?? 'text/plain; charset=utf-8');
res.setHeader('Cache-Control', 'no-cache, no-transform');
res.setHeader('X-Accel-Buffering', 'no');
res.flushHeaders();
```

Then pipe `upstream.body.getReader()` chunks straight to `res.write()`. No middleware between /chat and the response (e.g. no `compression()`) — those will absolutely buffer.

Also relevant: Vercel Hobby plan caps function duration at 10 s (5 min on Pro). If the AI takes longer than the plan limit, the stream is severed. Move to Pro or use Fluid Compute if you hit this.

---

## 10. General lesson: serverless is stateless

The single biggest source of pain in this repo family was assuming "it works locally" would carry over to Vercel. Three separate bugs (#2, #5, #7-related) all traced back to that. Rules of thumb going forward:

- **Never rely on in-memory state** across requests. Sessions, caches, rate-limit counters — all need to live somewhere every function instance can reach (cookie, Redis, DB).
- **CWD-relative paths are unreliable.** Always resolve to absolute via `import.meta.url` + `path.join`.
- **Static assets need `includeFiles`** (or move them to a folder Vercel auto-serves) if the serverless function reads them at runtime.
- **Verify the deploy actually happened** before debugging further. A silent "auto-deploy didn't fire" wastes an afternoon.
- **For streaming**: flush headers, disable proxy buffering, don't put buffering middleware in front of the streaming route.
