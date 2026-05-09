import express from 'express';
import cookieParser from 'cookie-parser';
import httpProxy from 'http-proxy';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  GetUserCommand,
} from '@aws-sdk/client-cognito-identity-provider';

// --- Config ---
const PORT = parseInt(process.env.GATEWAY_PORT || '80', 10);
const COGNITO_REGION = process.env.COGNITO_REGION || 'us-east-1';
const COGNITO_USER_POOL_ID = process.env.COGNITO_USER_POOL_ID || 'us-east-1_OKBUqHgjR';
const COGNITO_CLIENT_ID = process.env.COGNITO_CLIENT_ID || '7n9el71750kr4oao5g01uhlo5e';
const DATA_ROOT = process.env.DATA_ROOT || '/data';
const DAEMON_BIN = process.env.DAEMON_BIN || '/app/apps/daemon/dist/cli.js';
const APP_ROOT = process.env.APP_ROOT || '/app';
const WEB_STATIC = process.env.WEB_STATIC || '/app/apps/web/out';
const IDLE_TIMEOUT_MS = parseInt(process.env.IDLE_TIMEOUT_MS || '1800000', 10); // 30 min
const BASE_PORT = 7001;

// --- State ---
const daemons = new Map(); // userId -> { port, process, lastActivity }
let portCounter = 0;

// --- Cognito client ---
const cognito = new CognitoIdentityProviderClient({ region: COGNITO_REGION });

// --- Express app ---
const app = express();
app.use(cookieParser());

// Only parse JSON body for /auth routes (not /api — proxy needs raw stream)
const jsonParser = express.json();

// --- Proxy ---
const proxy = httpProxy.createProxyServer({ ws: true });
proxy.on('error', (err, req, res) => {
  console.error(`[proxy] error: ${err.message}`);
  if (res.writeHead) res.writeHead(502, { 'Content-Type': 'application/json' });
  if (res.end) res.end(JSON.stringify({ error: 'daemon unavailable' }));
});

// --- Auth helpers ---
function extractToken(req) {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7);
  return req.cookies?.od_token || null;
}

async function verifyToken(accessToken) {
  try {
    const cmd = new GetUserCommand({ AccessToken: accessToken });
    const user = await cognito.send(cmd);
    const sub = user.UserAttributes?.find(a => a.Name === 'sub')?.Value;
    const email = user.UserAttributes?.find(a => a.Name === 'email')?.Value;
    return { sub, email, username: user.Username };
  } catch {
    return null;
  }
}

// --- Daemon lifecycle ---
function allocatePort() {
  return BASE_PORT + (portCounter++ % 1000);
}

function ensureDaemon(userId) {
  const existing = daemons.get(userId);
  if (existing && !existing.process.killed) {
    existing.lastActivity = Date.now();
    return existing;
  }

  const port = allocatePort();
  const dataDir = path.join(DATA_ROOT, userId);
  mkdirSync(dataDir, { recursive: true });

  const child = spawn('node', [DAEMON_BIN, '--no-open'], {
    env: {
      ...process.env,
      OD_DATA_DIR: dataDir,
      OD_PORT: String(port),
      OD_BIND_HOST: '127.0.0.1',
      NODE_ENV: 'production',
    },
    cwd: APP_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout.on('data', d => process.stdout.write(`[daemon:${userId.slice(0, 8)}:${port}] ${d}`));
  child.stderr.on('data', d => process.stderr.write(`[daemon:${userId.slice(0, 8)}:${port}] ${d}`));
  child.on('exit', (code) => {
    console.log(`[daemon:${userId.slice(0, 8)}] exited with code ${code}`);
    daemons.delete(userId);
  });

  const entry = { port, process: child, lastActivity: Date.now() };
  daemons.set(userId, entry);
  console.log(`[gateway] started daemon for ${userId.slice(0, 8)} on port ${port}`);
  return entry;
}

async function waitForDaemon(port, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

// --- Idle reaper ---
setInterval(() => {
  const now = Date.now();
  for (const [userId, entry] of daemons) {
    if (now - entry.lastActivity > IDLE_TIMEOUT_MS) {
      console.log(`[gateway] reaping idle daemon for ${userId.slice(0, 8)}`);
      entry.process.kill('SIGTERM');
      daemons.delete(userId);
    }
  }
}, 60_000);

// --- Routes ---

// Login: email + password → Cognito tokens
app.post('/auth/login', jsonParser, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password required' });
  }
  try {
    const cmd = new InitiateAuthCommand({
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: COGNITO_CLIENT_ID,
      AuthParameters: { USERNAME: email, PASSWORD: password },
    });
    const result = await cognito.send(cmd);
    const auth = result.AuthenticationResult;
    if (!auth) {
      return res.status(401).json({ error: 'authentication failed', challenge: result.ChallengeName });
    }
    res.cookie('od_token', auth.AccessToken, {
      httpOnly: true,
      secure: process.env.COOKIE_SECURE === 'true',
      sameSite: 'lax',
      path: '/',
      maxAge: auth.ExpiresIn * 1000,
    });
    res.json({
      accessToken: auth.AccessToken,
      idToken: auth.IdToken,
      refreshToken: auth.RefreshToken,
      expiresIn: auth.ExpiresIn,
    });
  } catch (err) {
    console.error(`[auth] login failed: ${err.message}`);
    res.status(401).json({ error: err.message });
  }
});

// Refresh token
app.post('/auth/refresh', jsonParser, async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) return res.status(400).json({ error: 'refreshToken required' });
  try {
    const cmd = new InitiateAuthCommand({
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      ClientId: COGNITO_CLIENT_ID,
      AuthParameters: { REFRESH_TOKEN: refreshToken },
    });
    const result = await cognito.send(cmd);
    const auth = result.AuthenticationResult;
    if (!auth) return res.status(401).json({ error: 'refresh failed' });
    res.cookie('od_token', auth.AccessToken, {
      httpOnly: true,
      secure: process.env.COOKIE_SECURE === 'true',
      sameSite: 'lax',
      path: '/',
      maxAge: auth.ExpiresIn * 1000,
    });
    res.json({ accessToken: auth.AccessToken, expiresIn: auth.ExpiresIn });
  } catch (err) {
    res.status(401).json({ error: err.message });
  }
});

// Logout
app.post('/auth/logout', (req, res) => {
  res.clearCookie('od_token');
  res.json({ ok: true });
});

// Who am I
app.get('/auth/me', async (req, res) => {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ error: 'not authenticated' });
  const user = await verifyToken(token);
  if (!user) return res.status(401).json({ error: 'invalid token' });
  res.json(user);
});

// Auth middleware for /api/*
async function authMiddleware(req, res, next) {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ error: 'not authenticated' });
  const user = await verifyToken(token);
  if (!user) return res.status(401).json({ error: 'invalid token' });
  req.userId = user.sub;
  next();
}

// Public API routes (no auth required — used by frontend to detect daemon status)
const PUBLIC_API_PATHS = ['/health', '/agents', '/skills', '/design-systems'];

app.use('/api', async (req, res, next) => {
  // Allow public endpoints without auth
  if (PUBLIC_API_PATHS.some(p => req.path === p || req.path.startsWith(p + '/'))) {
    // Still need a daemon — use token if available, otherwise skip
    const token = extractToken(req);
    if (token) {
      const user = await verifyToken(token);
      if (user) { req.userId = user.sub; return next(); }
    }
    // No token but public route — return daemon-like response directly
    if (req.path === '/health') return res.json({ ok: true, version: '0.5.0', gateway: true });
    if (req.path === '/agents') {
      // Proxy to any running daemon or return empty
      const first = daemons.values().next().value;
      if (first) {
        req.url = '/api' + req.url;
        proxy.web(req, res, { target: `http://127.0.0.1:${first.port}` });
        return;
      }
      return res.json({ agents: [] });
    }
    return res.status(401).json({ error: 'not authenticated' });
  }
  // Protected routes require auth
  return authMiddleware(req, res, next);
});

// Proxy authenticated /api/* to user's daemon
app.use('/api', async (req, res) => {
  const daemon = ensureDaemon(req.userId);
  const ready = await waitForDaemon(daemon.port);
  if (!ready) return res.status(503).json({ error: 'daemon startup timeout' });
  req.url = '/api' + req.url; // restore full path for daemon
  proxy.web(req, res, { target: `http://127.0.0.1:${daemon.port}` });
});

// Login page
const LOGIN_HTML = path.join(path.dirname(new URL(import.meta.url).pathname), 'login.html');

// Login route
app.get('/login', (req, res) => res.sendFile(LOGIN_HTML));

// All other static files (OD web UI) — served at root
// Auth check: if requesting index.html (page navigation) without token, redirect to login
app.use((req, res, next) => {
  // Let static assets through (JS, CSS, images, fonts)
  if (req.path.startsWith('/_next') || req.path.startsWith('/assets') || req.path.startsWith('/frames') ||
      req.path.match(/\.(js|css|png|jpg|svg|ico|woff2?|ttf|json|map)$/)) {
    return next();
  }
  // Page navigation without token → login
  const token = req.cookies?.od_token;
  if (!token && req.path !== '/login' && req.accepts('html')) {
    return res.redirect('/login');
  }
  next();
});

app.use(express.static(WEB_STATIC));

// SPA fallback
app.get('*', (req, res) => {
  if (req.path === '/login') return res.sendFile(LOGIN_HTML);
  const index = path.join(WEB_STATIC, 'index.html');
  if (existsSync(index)) return res.sendFile(index);
  res.status(404).send('not found');
});

// --- WebSocket upgrade for SSE/streaming ---
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[gateway] listening on :${PORT}`);
  console.log(`[gateway] Cognito pool: ${COGNITO_USER_POOL_ID}, client: ${COGNITO_CLIENT_ID}`);
  console.log(`[gateway] data root: ${DATA_ROOT}`);
});

server.on('upgrade', async (req, socket, head) => {
  // Extract token from query or cookie
  const url = new URL(req.url, `http://127.0.0.1`);
  const token = url.searchParams.get('token') || req.headers.cookie?.match(/od_token=([^;]+)/)?.[1];
  if (!token) { socket.destroy(); return; }
  const user = await verifyToken(token);
  if (!user) { socket.destroy(); return; }
  const daemon = ensureDaemon(user.sub);
  const ready = await waitForDaemon(daemon.port);
  if (!ready) { socket.destroy(); return; }
  proxy.ws(req, socket, head, { target: `http://127.0.0.1:${daemon.port}` });
});
