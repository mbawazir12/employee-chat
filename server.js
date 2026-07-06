import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieSession from 'cookie-session';
import { handleAuthRoutes, withLogto } from '@logto/express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Base64url-decode a JWT's payload segment for logging. No signature check —
// verification is n8n's job.
const decodeJwtPayload = (jwt) => {
  try {
    const [, payload] = jwt.split('.');
    if (!payload) return null;
    const json = Buffer.from(payload, 'base64url').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
};

const {
  LOGTO_ENDPOINT,
  LOGTO_APP_ID,
  LOGTO_APP_SECRET,
  BASE_URL,
  COOKIE_SECRET,
  N8N_WEBHOOK_URL,
  EDGE_SHARED_SECRET,
  NODE_ENV,
  PORT = 3001,
} = process.env;

const logtoConfig = {
  endpoint: LOGTO_ENDPOINT,
  appId: LOGTO_APP_ID,
  appSecret: LOGTO_APP_SECRET,
  baseUrl: BASE_URL,
  fetchUserInfo: true,
};

const app = express();

// Vercel (and most hosts) sit behind a proxy; required for Secure cookies.
app.set('trust proxy', 1);

// cookie-session stores the session payload in a signed cookie itself — no
// server-side store needed, which fits Vercel's stateless functions. Logto's
// express storage only reads/writes string keys on req.session so it works
// transparently.
app.use(
  cookieSession({
    name: 'session',
    keys: [COOKIE_SECRET],
    maxAge: 14 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
  })
);

// Registers /logto/sign-in, /logto/sign-in-callback, /logto/sign-out.
app.use(handleAuthRoutes(logtoConfig));

// Serve the frontend from the same origin so the session cookie flows without
// a CORS credential handshake.
app.use(express.static(path.join(__dirname, 'public')));

const requireAuth = (req, res, next) => {
  if (!req.user?.isAuthenticated) {
    return res.status(401).json({ error: 'not_authenticated' });
  }
  req.username = req.user.userInfo?.username || req.user.claims?.sub;
  next();
};

// Lightweight status endpoint for the frontend to render login state.
app.get('/me', withLogto(logtoConfig), (req, res) => {
  if (!req.user?.isAuthenticated) return res.json({ authenticated: false });
  res.json({
    authenticated: true,
    username: req.user.userInfo?.username ?? req.user.claims?.sub ?? null,
  });
});

// Protected chat: streams n8n's response body straight through to the browser.
// n8n's Webhook node must be set to "Streaming" response mode.
//
// Contract with n8n:
//   POST N8N_WEBHOOK_URL
//   Content-Type: application/json
//   x-edge-secret:  <shared secret proving the call came from us>
//   Authorization:  Bearer <Logto ID token, signed ES384, verifiable via JWKS>
//   body: { "message": "<user text>", "sessionId": "<UUID from the browser tab>" }
//
// sessionId keys n8n's memory node so the AI remembers the current chat, and
// only the current chat — the browser generates it, stores it in
// sessionStorage, and rotates it when the user hits "New chat". No
// conversation history is kept on this edge.
app.post('/chat', withLogto(logtoConfig), requireAuth, express.json({ limit: '32kb' }), async (req, res) => {
  const { message, sessionId } = req.body ?? {};
  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'bad_request', detail: 'message required' });
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    return res.status(400).json({ error: 'bad_request', detail: 'sessionId required' });
  }

  const idToken = req.session?.idToken;
  const claims = idToken ? decodeJwtPayload(idToken) : null;
  console.log('[chat] forwarding to n8n', {
    sessionId,
    hasIdToken: Boolean(idToken),
    sub: claims?.sub,
    expiresInSec: claims?.exp ? claims.exp - Math.floor(Date.now() / 1000) : null,
    messageLen: message.length,
  });

  let upstream;
  try {
    upstream = await fetch(N8N_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-edge-secret': EDGE_SHARED_SECRET,
        ...(idToken && { Authorization: `Bearer ${idToken}` }),
      },
      body: JSON.stringify({ message, sessionId }),
    });
  } catch (err) {
    console.error('[chat] fetch to n8n failed:', err);
    return res.status(502).json({ error: 'chat_failed', detail: err.message });
  }

  if (!upstream.ok) {
    const detail = await upstream.text();
    console.error('[chat] n8n rejected:', upstream.status, detail);
    return res.status(502).json({
      error: 'chat_failed',
      upstreamStatus: upstream.status,
      detail,
    });
  }

  // Stream pass-through — whatever n8n emits (plain text, NDJSON, SSE) reaches
  // the browser byte-for-byte. flushHeaders() and X-Accel-Buffering=no keep
  // Vercel / any nginx-style proxy from buffering the whole response.
  res.status(200);
  res.setHeader('Content-Type', upstream.headers.get('content-type') ?? 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch (err) {
    console.error('[chat] stream error:', err);
  } finally {
    res.end();
  }
});

// On Vercel the platform invokes the exported handler per request — no port.
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Chat edge on :${PORT}`);
  });
}

export default app;
