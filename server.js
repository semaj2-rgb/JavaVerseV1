require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const Database = require("better-sqlite3");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { spawn, spawnSync } = require("child_process");

const app = express();
app.set("trust proxy", 1); // Render (and most hosts) puts the app behind one reverse-proxy hop; without this, express-rate-limit refuses to start validating requests and crashes the process on the first incoming request.
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === "production";
const SESSION_COOKIE = "javaverse_session";
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const DB_PATH = process.env.DB_PATH || "./data/javaverse.sqlite";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NO_EXPIRY = 4102444800000; // admin accounts: year 2100

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  console.error("ERROR: Set SESSION_SECRET in .env to a random secret of at least 32 characters.");
  process.exit(1);
}
if (!process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 12 ||
    process.env.ADMIN_PASSWORD === "change-this-admin-password-now") {
  console.error("ERROR: Set ADMIN_PASSWORD in .env to a unique password of at least 12 characters.");
  process.exit(1);
}

fs.mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin')),
  access_expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS access_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  duration_days INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  redeemed_by INTEGER REFERENCES users(id),
  redeemed_at INTEGER,
  created_by INTEGER NOT NULL REFERENCES users(id),
  note TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
`);
db.exec(`
CREATE TABLE IF NOT EXISTS oauth_links (
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(provider, provider_user_id),
  UNIQUE(provider, user_id)
);
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  access_key_hash TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`);
// Lightweight migration: columns added in the combined version (safe on databases from JavaVerse Online).
const userCols = db.prepare("PRAGMA table_info(users)").all().map(c => c.name);
if (!userCols.includes("banned")) db.exec("ALTER TABLE users ADD COLUMN banned INTEGER NOT NULL DEFAULT 0");
if (!userCols.includes("ban_reason")) db.exec("ALTER TABLE users ADD COLUMN ban_reason TEXT");
if (!userCols.includes("banned_at")) db.exec("ALTER TABLE users ADD COLUMN banned_at INTEGER");
if (!userCols.includes("last_login_at")) db.exec("ALTER TABLE users ADD COLUMN last_login_at INTEGER");

const now = () => Date.now();
const sha256 = s => crypto.createHash("sha256").update(s).digest("hex");
const makeToken = () => crypto.randomBytes(32).toString("hex");
const normalizeEmail = s => String(s || "").trim().toLowerCase();
const normalizeUsername = s => String(s || "").trim();

// Profile information returned to the signed-in user (never includes the password hash).
function safeUser(u) {
  const key = db.prepare("SELECT duration_days FROM access_keys WHERE redeemed_by=?").get(u.id);
  return {
    id: u.id, username: u.username, email: u.email, role: u.role,
    accessExpiresAt: u.access_expires_at, createdAt: u.created_at,
    lastLoginAt: u.last_login_at || null, banned: !!u.banned,
    plan: key ? key.duration_days : null
  };
}

const adminUsername = String(process.env.ADMIN_USERNAME || "admin").trim();
const adminHash = bcrypt.hashSync(process.env.ADMIN_PASSWORD, 12);
const existingAdmin = db.prepare("SELECT id FROM users WHERE role='admin' LIMIT 1").get();
if (existingAdmin) {
  db.prepare("UPDATE users SET username=?, email=?, password_hash=?, banned=0, ban_reason=NULL WHERE id=?")
    .run(adminUsername, "admin@javaverse.local", adminHash, existingAdmin.id);
} else {
  db.prepare("INSERT INTO users (username,email,password_hash,role,access_expires_at,created_at) VALUES (?,?,?,?,?,?)")
    .run(adminUsername, "admin@javaverse.local", adminHash, "admin", NO_EXPIRY, now());
}

app.disable("x-powered-by");
if (IS_PROD) {
  // Render terminates TLS at its proxy and forwards plain HTTP, so req.secure only reflects
  // reality because of app.set("trust proxy", 1) above. Belt-and-braces redirect in case the
  // app is ever reached over plain HTTP (e.g. a misconfigured custom domain).
  app.use((req, res, next) => { if (!req.secure) return res.redirect(301, "https://" + req.headers.host + req.originalUrl); next(); });
}
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "500kb" }));
app.use(express.urlencoded({ extended: false, limit: "2kb" })); // raised from 20kb so the built-in IDE can submit multi-file Java projects (JSON-escaping overhead means the raw body needs headroom above the 300KB project limit below)
app.use(cookieParser());
app.use(express.static(path.join(__dirname, "public")));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "Too many attempts. Please wait and try again." } });

function createSession(userId, res) {
  const raw = makeToken();
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)")
    .run(sha256(raw), userId, now() + SESSION_MS, now());
  res.cookie(SESSION_COOKIE, raw, { httpOnly: true, secure: IS_PROD, sameSite: "lax", maxAge: SESSION_MS, path: "/" });
}
function clearSession(req, res) {
  const raw = req.cookies[SESSION_COOKIE];
  if (raw) db.prepare("DELETE FROM sessions WHERE token_hash=?").run(sha256(raw));
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: IS_PROD, sameSite: "lax", path: "/" });
}
function bannedMessage(u) {
  return "This account has been banned." + (u.ban_reason ? " Reason: " + u.ban_reason : "") + " Contact the administrator if you think this is a mistake.";
}
function requireAuth(req, res, next) {
  const raw = req.cookies[SESSION_COOKIE];
  if (!raw) return res.status(401).json({ error: "Please sign in." });
  const session = db.prepare("SELECT s.expires_at AS session_expires_at, u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?").get(sha256(raw));
  if (!session || session.session_expires_at < now()) {
    clearSession(req, res);
    return res.status(401).json({ error: "Session expired. Please sign in again." });
  }
  if (session.role !== "admin" && session.banned) {
    clearSession(req, res);
    return res.status(403).json({ error: bannedMessage(session), code: "BANNED" });
  }
  if (session.role !== "admin" && session.access_expires_at <= now()) {
    clearSession(req, res);
    return res.status(403).json({ error: "Your access has expired. Contact the administrator for a new key.", code: "EXPIRED" });
  }
  req.user = session;
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") return res.status(403).json({ error: "Administrator access required." });
  next();
}
const validPassword = p => typeof p === "string" && p.length >= 10 && p.length <= 128;
const keyDisplay = raw => raw.match(/.{1,4}/g).join("-");
const logAdmin = (adminId, userId, action, detail) =>
  db.prepare("INSERT INTO admin_log (admin_id,user_id,action,detail,created_at) VALUES (?,?,?,?,?)").run(adminId, userId ?? null, action, detail ?? null, now());

app.get("/api/health", (req, res) => res.json({ ok: true }));
app.get("/api/me", requireAuth, (req, res) => res.json({ user: safeUser(req.user) }));

// Learning content is only served to signed-in users with active, non-banned access.
// Expired or banned accounts cannot read it, even if they know the file names.
const CONTENT_FILES = { "learn-data.js": "learn-data.js", "java-reference.js": "java-reference.js" };
app.get("/api/content/:file", requireAuth, (req, res) => {
  const name = CONTENT_FILES[req.params.file];
  if (!name) return res.status(404).json({ error: "Not found." });
  res.set("Cache-Control", "no-store");
  res.type("application/javascript").sendFile(path.join(__dirname, "protected", name));
});

/* ------------------------------ BUILT-IN JAVA IDE ------------------------------ */
// Compiles and runs real, user-submitted Java projects with a real JDK (javac + java).
// Requires a JDK on PATH (see README). Gracefully reports 503 if one isn't installed.
function detectJava() {
  try {
    const jc = spawnSync("javac", ["-version"], { timeout: 5000 });
    const jr = spawnSync("java", ["-version"], { timeout: 5000 });
    return !jc.error && !jr.error && jc.status === 0 && jr.status === 0;
  } catch { return false; }
}
const JAVA_AVAILABLE = detectJava();
console.log(JAVA_AVAILABLE
  ? "Java compiler detected (javac/java on PATH). The built-in IDE's Run button is enabled."
  : "NOTE: javac/java were not found on PATH. The built-in IDE's Run button will report 'Java compiler not installed' until a JDK is added (see README / Dockerfile).");

const runLimiter = rateLimit({ windowMs: 5 * 60 * 1000, limit: 40, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "You're running code too frequently. Wait a few minutes and try again." } });

const IDE_MAX_FILES = 40;
const IDE_MAX_FILE_BYTES = 60 * 1024;
const IDE_MAX_TOTAL_BYTES = 300 * 1024;
const IDE_MAX_OUTPUT_CHARS = 20000;
const IDE_COMPILE_TIMEOUT_MS = 15000;
const IDE_RUN_TIMEOUT_MS = 10000;

// Only a safe relative *.java path, no traversal, no absolute paths, no odd characters.
function safeJavaRelPath(raw) {
  if (typeof raw !== "string") return null;
  const p = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!p || p.length > 150 || !/^[A-Za-z0-9_\-./]+\.java$/.test(p)) return null;
  const parts = p.split("/").filter(Boolean);
  if (parts.length > 6 || parts.some(seg => seg === "." || seg === "..")) return null;
  return parts.join("/");
}
function trimOutput(s) {
  s = String(s || "");
  return s.length > IDE_MAX_OUTPUT_CHARS ? s.slice(0, IDE_MAX_OUTPUT_CHARS) + `\n… output truncated at ${IDE_MAX_OUTPUT_CHARS.toLocaleString()} characters.` : s;
}
// Never rejects — always resolves with { code, stdout, stderr, timedOut } so callers don't need try/catch.
// Bounded to timeoutMs (+ a short grace period): if a killed process leaves an orphaned grandchild
// holding the stdout/stderr pipes open (observed with shell-wrapped launchers), we still resolve on
// schedule instead of hanging the HTTP response.
function runProcess(cmd, args, cwd, stdin, timeoutMs) {
  return new Promise(resolve => {
    let settled = false, stdout = "", stderr = "", timedOut = false, child, killTimer, graceTimer;
    const finish = code => { if (settled) return; settled = true; clearTimeout(killTimer); clearTimeout(graceTimer); resolve({ code, stdout, stderr, timedOut }); };
    try { child = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"] }); }
    catch (err) { resolve({ code: null, stdout: "", stderr: String((err && err.message) || err), timedOut: false }); return; }
    killTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
      graceTimer = setTimeout(() => finish(null), 3000);
    }, timeoutMs);
    child.stdout.on("data", d => { if (stdout.length < IDE_MAX_OUTPUT_CHARS * 2) stdout += d.toString(); });
    child.stderr.on("data", d => { if (stderr.length < IDE_MAX_OUTPUT_CHARS * 2) stderr += d.toString(); });
    child.on("error", err => { stderr += String((err && err.message) || err); finish(null); });
    child.on("close", code => finish(code));
    try { if (stdin) child.stdin.write(String(stdin).slice(0, 20000)); } catch {}
    try { child.stdin.end(); } catch {}
  });
}
function cleanupDir(dir) { fs.rm(dir, { recursive: true, force: true }, () => {}); }

app.get("/api/ide/status", requireAuth, (req, res) => res.json({ javaAvailable: JAVA_AVAILABLE }));

app.post("/api/ide/run", requireAuth, runLimiter, async (req, res) => {
  if (!JAVA_AVAILABLE) {
    return res.status(503).json({
      error: "No Java compiler (JDK) is installed on this server, so custom code can't be compiled yet. Install a JDK (e.g. Temurin 21) and restart the server — or deploy with the included Dockerfile, which installs one automatically.",
      javaAvailable: false
    });
  }
  const filesIn = Array.isArray(req.body.files) ? req.body.files : [];
  const stdin = typeof req.body.stdin === "string" ? req.body.stdin.slice(0, 20000) : "";
  if (!filesIn.length) return res.status(400).json({ error: "No files to run. Create at least one .java file." });
  if (filesIn.length > IDE_MAX_FILES) return res.status(400).json({ error: `A run is limited to ${IDE_MAX_FILES} files.` });

  const clean = [];
  let totalBytes = 0;
  for (const f of filesIn) {
    const rel = safeJavaRelPath(f && f.path);
    if (!rel) return res.status(400).json({ error: `Invalid file name: ${f && f.path}. Use letters, numbers, dashes, underscores, and folders, ending in .java.` });
    const content = typeof f.content === "string" ? f.content : "";
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > IDE_MAX_FILE_BYTES) return res.status(400).json({ error: `${rel} is larger than the ${Math.round(IDE_MAX_FILE_BYTES / 1024)}KB per-file limit.` });
    totalBytes += bytes;
    clean.push({ rel, content });
  }
  if (totalBytes > IDE_MAX_TOTAL_BYTES) return res.status(400).json({ error: `This project is larger than the ${Math.round(IDE_MAX_TOTAL_BYTES / 1024)}KB total limit.` });

  const entryRel = safeJavaRelPath(req.body.entry);
  const entryFile = clean.find(f => f.rel === entryRel) || clean[0];
  const classMatch = entryFile.content.match(/public\s+(?:final\s+|abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
  const mainClass = classMatch ? classMatch[1] : path.basename(entryFile.rel, ".java");

  const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "jv-run-"));
  try {
    for (const f of clean) {
      const abs = path.join(tmpRoot, f.rel);
      if (!(abs + path.sep).startsWith(tmpRoot + path.sep)) continue; // belt-and-braces traversal guard
      await fs.promises.mkdir(path.dirname(abs), { recursive: true });
      await fs.promises.writeFile(abs, f.content, "utf8");
    }
  } catch {
    cleanupDir(tmpRoot);
    return res.status(500).json({ error: "Could not prepare the project to run." });
  }

  const compile = await runProcess("javac", ["-d", ".", "-encoding", "UTF-8", ...clean.map(f => f.rel)], tmpRoot, "", IDE_COMPILE_TIMEOUT_MS);
  if (compile.code === null && !compile.timedOut) {
    cleanupDir(tmpRoot);
    return res.status(500).json({ error: "Could not start the Java compiler." + (compile.stderr ? " (" + compile.stderr + ")" : "") });
  }
  if (compile.timedOut || compile.code !== 0) {
    cleanupDir(tmpRoot);
    return res.json({ ok: false, stage: "compile", javaAvailable: true, output: compile.timedOut ? "Compilation timed out." : trimOutput(compile.stderr || compile.stdout || "Compilation failed.") });
  }

  const run = await runProcess("java", ["-Xmx128m", "-XX:+UseSerialGC", "-cp", ".", mainClass], tmpRoot, stdin, IDE_RUN_TIMEOUT_MS);
  cleanupDir(tmpRoot);
  if (run.code === null && !run.timedOut) return res.status(500).json({ error: "Could not run the compiled program." + (run.stderr ? " (" + run.stderr + ")" : "") });

  res.json({
    ok: run.code === 0 && !run.timedOut, stage: "run", javaAvailable: true, exitCode: run.code, timedOut: run.timedOut,
    output: run.timedOut ? trimOutput(run.stdout) + `\n… program timed out after ${IDE_RUN_TIMEOUT_MS / 1000}s (an infinite loop?) and was stopped.` : trimOutput(run.stdout + (run.stderr ? "\n" + run.stderr : ""))
  });
});


// OAuth uses Authorization Code flow and a one-time state value stored server-side.
function oauthConfig(provider) {
  const base = String(process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  if (provider === "google") return {
    clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    redirectUri: base + "/auth/google/callback",
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    profile: "https://openidconnect.googleapis.com/v1/userinfo",
    scope: "openid email profile"
  };
  return {
    clientId: process.env.FACEBOOK_CLIENT_ID, clientSecret: process.env.FACEBOOK_CLIENT_SECRET,
    redirectUri: base + "/auth/facebook/callback",
    authorize: "https://www.facebook.com/" + (process.env.FACEBOOK_API_VERSION || "v23.0") + "/dialog/oauth",
    token: "https://graph.facebook.com/" + (process.env.FACEBOOK_API_VERSION || "v23.0") + "/oauth/access_token",
    profile: "https://graph.facebook.com/" + (process.env.FACEBOOK_API_VERSION || "v23.0") + "/me?fields=id,name,email",
    scope: "email,public_profile"
  };
}
function oauthFailure(res, message) {
  return res.redirect("/?authError=" + encodeURIComponent(message));
}
for (const provider of ["google", "facebook"]) {
  app.post("/auth/" + provider, authLimiter, (req, res) => {
    const c = oauthConfig(provider);
    if (!c.clientId || !c.clientSecret || !process.env.PUBLIC_BASE_URL) return oauthFailure(res, provider + " sign-in is not configured yet.");
    const accessKey = String((req.body && req.body.accessKey) || req.query.accessKey || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const state = makeToken();
    db.prepare("INSERT INTO oauth_states(state_hash,provider,access_key_hash,expires_at,created_at) VALUES (?,?,?,?,?)")
      .run(sha256(state), provider, accessKey ? sha256(accessKey) : null, now() + 10 * 60 * 1000, now());
    res.cookie("javaverse_oauth_state", state, { httpOnly: true, secure: IS_PROD, sameSite: "lax", maxAge: 10 * 60 * 1000, path: "/" });
    const params = new URLSearchParams({ client_id: c.clientId, redirect_uri: c.redirectUri, response_type: "code", scope: c.scope, state });
    if (provider === "google") params.set("prompt", "select_account");
    res.redirect(c.authorize + "?" + params.toString());
  });
  app.get("/auth/" + provider + "/callback", authLimiter, async (req, res) => {
    const state = String(req.query.state || "");
    const cookieState = String(req.cookies.javaverse_oauth_state || "");
    res.clearCookie("javaverse_oauth_state", { httpOnly: true, secure: IS_PROD, sameSite: "lax", path: "/" });
    if (!state || !cookieState || state.length !== cookieState.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(cookieState))) return oauthFailure(res, "Sign-in could not be verified. Please try again.");
    const saved = db.prepare("SELECT * FROM oauth_states WHERE state_hash=? AND provider=? AND expires_at>?").get(sha256(state), provider, now());
    db.prepare("DELETE FROM oauth_states WHERE state_hash=?").run(sha256(state));
    if (!saved || typeof req.query.code !== "string") return oauthFailure(res, "Sign-in expired or was cancelled. Please try again.");
    try {
      const c = oauthConfig(provider);
      const tokenResponse = await fetch(c.token, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams({ code: req.query.code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: c.redirectUri, grant_type: "authorization_code" }) });
      const tokenData = await tokenResponse.json();
      if (!tokenResponse.ok || !tokenData.access_token) throw new Error("OAuth token exchange failed");
      const profileResponse = await fetch(provider === "google" ? c.profile : c.profile, { headers: { Authorization: "Bearer " + tokenData.access_token, Accept: "application/json" } });
      const profile = await profileResponse.json();
      if (!profileResponse.ok || !profile.id || !profile.email || (provider === "google" && profile.email_verified !== true)) throw new Error("Provider did not return a verified email");
      const email = normalizeEmail(profile.email);
      let user = db.prepare("SELECT u.* FROM oauth_links l JOIN users u ON u.id=l.user_id WHERE l.provider=? AND l.provider_user_id=?").get(provider, String(profile.sub || profile.id));
      if (!user) {
        user = db.prepare("SELECT * FROM users WHERE email=?").get(email);
        if (user) {
          // Link only when the provider has verified ownership of the same email.
          db.prepare("INSERT OR IGNORE INTO oauth_links(provider,provider_user_id,user_id,created_at) VALUES (?,?,?,?)").run(provider, String(profile.sub || profile.id), user.id, now());
        } else {
          if (!saved.access_key_hash) return oauthFailure(res, "To create a new account, start social sign-in with an access key. Existing accounts can sign in directly.");
          const key = db.prepare("SELECT * FROM access_keys WHERE key_hash=? AND redeemed_at IS NULL").get(saved.access_key_hash);
          if (!key || (key.expires_at && key.expires_at <= now())) return oauthFailure(res, "That access key is invalid, expired, or already used.");
          const displayName = String(profile.name || profile.given_name || "java learner").toLowerCase().replace(/[^a-z0-9_.-]+/g, "_").replace(/^[_\-.]+|[_\-.]+$/g, "").slice(0, 16) || "java_learner";
          let username = displayName, suffix = 1;
          while (db.prepare("SELECT id FROM users WHERE lower(username)=lower(?)").get(username)) username = (displayName.slice(0, 18) + suffix++);
          const created = now();
          const create = db.transaction(() => {
            const result = db.prepare("INSERT INTO users(username,email,password_hash,role,access_expires_at,created_at,last_login_at) VALUES(?,?,?,'user',?,?,?)")
              .run(username, email, bcrypt.hashSync(makeToken(), 12), created + key.duration_days * DAY, created, created);
            const uid = Number(result.lastInsertRowid);
            const updated = db.prepare("UPDATE access_keys SET redeemed_by=?,redeemed_at=? WHERE id=? AND redeemed_at IS NULL").run(uid, created, key.id);
            if (updated.changes !== 1) throw new Error("KEY_ALREADY_REDEEMED");
            db.prepare("INSERT INTO oauth_links(provider,provider_user_id,user_id,created_at) VALUES (?,?,?,?)").run(provider, String(profile.sub || profile.id), uid, created);
            return uid;
          });
          const uid = create();
          user = db.prepare("SELECT * FROM users WHERE id=?").get(uid);
        }
      }
      if (user.role !== "admin" && user.banned) return oauthFailure(res, "This account has been banned.");
      if (user.role !== "admin" && user.access_expires_at <= now()) return oauthFailure(res, "Your JavaVerse access has expired.");
      db.prepare("UPDATE users SET last_login_at=? WHERE id=?").run(now(), user.id);
      createSession(user.id, res);
      return res.redirect("/");
    } catch (err) {
      console.error("OAuth callback failed:", provider, err.message);
      return oauthFailure(res, "Social sign-in failed. Check provider configuration and try again.");
    }
  });
}

const resetLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false, message: { error: "Too many reset attempts. Please wait and try again." } });
async function sendResetEmail({ to, link }) {
  // Resend delivers reset links to any inbox, including Gmail; API key stays server-side.
  if (!process.env.RESEND_API_KEY || !process.env.SMTP_FROM) return false;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.SMTP_FROM, to: [to], subject: "Reset your JavaVerse password",
      text: "A password reset was requested for your JavaVerse account. This link expires in 30 minutes and can only be used once:\n\n" + link + "\n\nIf you did not request this, ignore this email.",
      html: `<p>A password reset was requested for your JavaVerse account.</p><p><a href="${link}">Reset your password</a></p><p>This link expires in 30 minutes and can only be used once. If you did not request this, ignore this email.</p>`
    })
  });
  return response.ok;
}
app.post("/api/password/forgot", resetLimiter, async (req, res) => {
  const generic = { message: "If an account exists for that email, a password reset link will be sent." };
  const email = normalizeEmail(req.body.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.json(generic);
  const user = db.prepare("SELECT * FROM users WHERE email=?").get(email);
  if (!user || user.role === "admin") return res.json(generic);
  if (!process.env.RESEND_API_KEY || !process.env.SMTP_FROM) {
    console.error("Password reset requested but SMTP is not configured.");
    return res.status(503).json({ error: "Password reset email is not configured yet. Please contact the administrator." });
  }
  const token = makeToken(), expires = now() + 30 * 60 * 1000;
  db.prepare("DELETE FROM password_reset_tokens WHERE user_id=? OR expires_at<=?").run(user.id, now());
  db.prepare("INSERT INTO password_reset_tokens(token_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)").run(sha256(token), user.id, expires, now());
  const link = String(process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "") + "/?resetToken=" + encodeURIComponent(token);
  try {
    const delivered = await sendResetEmail({ to: user.email, link });
    if (!delivered) throw new Error("Email provider rejected the message");
  } catch (err) {
    db.prepare("DELETE FROM password_reset_tokens WHERE token_hash=?").run(sha256(token));
    console.error("Reset email delivery failed:", err.message);
    return res.status(503).json({ error: "Could not send the reset email right now. Please try again later." });
  }
  res.json(generic);
});
app.post("/api/password/reset", resetLimiter, (req, res) => {
  const token = String(req.body.token || ""), password = req.body.password;
  if (!/^[a-f0-9]{64}$/.test(token) || !validPassword(password)) return res.status(400).json({ error: "The reset link or password is invalid." });
  const row = db.prepare("SELECT * FROM password_reset_tokens WHERE token_hash=? AND expires_at>?").get(sha256(token), now());
  if (!row) return res.status(400).json({ error: "This reset link has expired or already been used. Request a new one." });
  const tx = db.transaction(() => {
    db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(bcrypt.hashSync(password, 12), row.user_id);
    db.prepare("DELETE FROM password_reset_tokens WHERE user_id=?").run(row.user_id);
    db.prepare("DELETE FROM sessions WHERE user_id=?").run(row.user_id);
    db.prepare("DELETE FROM oauth_states WHERE expires_at<=?").run(now());
  });
  tx();
  res.json({ message: "Password reset successfully. Please sign in with your new password." });
});

app.post("/api/signup", authLimiter, (req, res) => {
  const username = normalizeUsername(req.body.username);
  const email = normalizeEmail(req.body.email);
  const password = req.body.password;
  const accessKey = String(req.body.accessKey || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (username.length < 3 || username.length > 24 || !/^[a-zA-Z0-9_.-]+$/.test(username))
    return res.status(400).json({ error: "Username must be 3–24 characters and use letters, numbers, dots, dashes, or underscores." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
    return res.status(400).json({ error: "Enter a valid email address." });
  if (!validPassword(password)) return res.status(400).json({ error: "Password must be 10–128 characters." });
  if (!accessKey) return res.status(400).json({ error: "An access key is required to create an account." });

  const key = db.prepare("SELECT * FROM access_keys WHERE key_hash=?").get(sha256(accessKey));
  if (!key) return res.status(400).json({ error: "That access key is invalid or has already been used." });
  if (key.redeemed_at) return res.status(400).json({ error: "That access key has already been used." });
  if (key.expires_at && key.expires_at <= now()) return res.status(400).json({ error: "That access key has expired." });
  if (db.prepare("SELECT id FROM users WHERE lower(username)=lower(?) OR email=?").get(username, email))
    return res.status(409).json({ error: "That username or email is already registered." });

  const createdAt = now();
  const expiresAt = createdAt + key.duration_days * DAY;
  const insertUser = db.prepare("INSERT INTO users (username,email,password_hash,role,access_expires_at,created_at,last_login_at) VALUES (?,?,?,?,?,?,?)");
  const redeemKey = db.prepare("UPDATE access_keys SET redeemed_by=?, redeemed_at=? WHERE id=? AND redeemed_at IS NULL");
  const transaction = db.transaction(() => {
    const result = insertUser.run(username, email, bcrypt.hashSync(password, 12), "user", expiresAt, createdAt, createdAt);
    const changed = redeemKey.run(Number(result.lastInsertRowid), createdAt, key.id);
    if (changed.changes !== 1) throw new Error("KEY_ALREADY_REDEEMED");
    return Number(result.lastInsertRowid);
  });
  try {
    const userId = transaction();
    createSession(userId, res);
    return res.status(201).json({ user: safeUser(db.prepare("SELECT * FROM users WHERE id=?").get(userId)) });
  } catch (e) {
    if (e.message === "KEY_ALREADY_REDEEMED") return res.status(409).json({ error: "That access key has already been used." });
    if (String(e.message).includes("UNIQUE")) return res.status(409).json({ error: "That username or email is already registered." });
    console.error(e);
    return res.status(500).json({ error: "Could not create account." });
  }
});

app.post("/api/signin", authLimiter, (req, res) => {
  const identifier = String(req.body.identifier || "").trim();
  const password = req.body.password;
  const user = db.prepare("SELECT * FROM users WHERE lower(username)=lower(?) OR lower(email)=lower(?)").get(identifier, identifier);
  if (!user || typeof password !== "string" || !bcrypt.compareSync(password, user.password_hash))
    return res.status(401).json({ error: "Invalid username/email or password." });
  if (user.role !== "admin" && user.banned) return res.status(403).json({ error: bannedMessage(user), code: "BANNED" });
  if (user.role !== "admin" && user.access_expires_at <= now())
    return res.status(403).json({ error: "Your access has expired. Ask the administrator for a new access key.", code: "EXPIRED" });
  db.prepare("UPDATE users SET last_login_at=? WHERE id=?").run(now(), user.id);
  createSession(user.id, res);
  res.json({ user: safeUser(db.prepare("SELECT * FROM users WHERE id=?").get(user.id)) });
});
app.post("/api/signout", (req, res) => { clearSession(req, res); res.json({ ok: true }); });

// Profile: change own password (other sessions are signed out).
app.post("/api/profile/password", requireAuth, authLimiter, (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (typeof currentPassword !== "string" || !bcrypt.compareSync(currentPassword, req.user.password_hash))
    return res.status(400).json({ error: "Your current password is incorrect." });
  if (!validPassword(newPassword)) return res.status(400).json({ error: "New password must be 10–128 characters." });
  if (req.user.role === "admin") return res.status(400).json({ error: "The admin password is set in the server .env file (ADMIN_PASSWORD)." });
  const raw = req.cookies[SESSION_COOKIE];
  db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(bcrypt.hashSync(newPassword, 12), req.user.id);
  db.prepare("DELETE FROM sessions WHERE user_id=? AND token_hash<>?").run(req.user.id, sha256(raw));
  res.json({ ok: true });
});

/* ------------------------------ ADMIN ------------------------------ */
app.get("/api/admin/stats", requireAuth, requireAdmin, (req, res) => {
  const t = now();
  const one = (sql, ...a) => db.prepare(sql).get(...a).n;
  res.json({
    totalUsers: one("SELECT COUNT(*) n FROM users WHERE role='user'"),
    activeUsers: one("SELECT COUNT(*) n FROM users WHERE role='user' AND banned=0 AND access_expires_at>?", t),
    expiredUsers: one("SELECT COUNT(*) n FROM users WHERE role='user' AND banned=0 AND access_expires_at<=?", t),
    bannedUsers: one("SELECT COUNT(*) n FROM users WHERE role='user' AND banned=1"),
    unusedKeys: one("SELECT COUNT(*) n FROM access_keys WHERE redeemed_at IS NULL"),
    usedKeys: one("SELECT COUNT(*) n FROM access_keys WHERE redeemed_at IS NOT NULL"),
    expiringSoon: one("SELECT COUNT(*) n FROM users WHERE role='user' AND banned=0 AND access_expires_at>? AND access_expires_at<=?", t, t + 3 * DAY)
  });
});

app.get("/api/admin/keys", requireAuth, requireAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT k.id,k.key_prefix,k.duration_days,k.created_at,k.expires_at,k.redeemed_at,k.note,
           u.username AS redeemed_username
    FROM access_keys k LEFT JOIN users u ON u.id=k.redeemed_by
    ORDER BY k.id DESC LIMIT 200
  `).all();
  res.json({ keys: rows });
});
app.post("/api/admin/keys", requireAuth, requireAdmin, (req, res) => {
  const duration = Number(req.body.durationDays);
  const note = String(req.body.note || "").trim().slice(0, 100);
  const quantity = Math.min(Math.max(Number(req.body.quantity) || 1, 1), 10);
  if (![1, 30, 365].includes(duration)) return res.status(400).json({ error: "Choose 1, 30, or 365 days." });
  const insert = db.prepare("INSERT INTO access_keys (key_hash,key_prefix,duration_days,created_at,created_by,note) VALUES (?,?,?,?,?,?)");
  const keys = [];
  db.transaction(() => {
    for (let i = 0; i < quantity; i++) {
      const raw = crypto.randomBytes(12).toString("hex").toUpperCase();
      const formatted = keyDisplay(raw);
      insert.run(sha256(raw), formatted.slice(0, 9) + "…", duration, now(), req.user.id, note || null);
      keys.push(formatted);
    }
  })();
  logAdmin(req.user.id, null, "keys.generate", `${quantity} × ${duration} day key(s)`);
  // Full keys are returned only once. Only their hashes are stored in the database.
  res.status(201).json({ keys, key: keys[0], durationDays: duration, note });
});
app.delete("/api/admin/keys/:id", requireAuth, requireAdmin, (req, res) => {
  const key = db.prepare("SELECT id,redeemed_at FROM access_keys WHERE id=?").get(Number(req.params.id));
  if (!key) return res.status(404).json({ error: "Key not found." });
  if (key.redeemed_at) return res.status(400).json({ error: "Redeemed keys cannot be deleted from this panel." });
  db.prepare("DELETE FROM access_keys WHERE id=?").run(key.id);
  logAdmin(req.user.id, null, "keys.revoke", `key #${key.id}`);
  res.json({ ok: true });
});

app.get("/api/admin/users", requireAuth, requireAdmin, (req, res) => {
  const users = db.prepare(`
    SELECT u.id,u.username,u.email,u.role,u.access_expires_at,u.created_at,u.last_login_at,u.banned,u.ban_reason,u.banned_at,
           (SELECT duration_days FROM access_keys k WHERE k.redeemed_by=u.id) AS plan
    FROM users u WHERE u.role='user' ORDER BY u.id DESC LIMIT 500
  `).all();
  res.json({ users });
});

// Extend or deduct access time. action: "extend" | "deduct"; unit: "hours" | "days".
app.post("/api/admin/users/:id/time", requireAuth, requireAdmin, (req, res) => {
  const action = req.body.action;
  const unit = req.body.unit === "hours" ? "hours" : "days";
  const amount = Number(req.body.amount);
  if (!["extend", "deduct"].includes(action)) return res.status(400).json({ error: "Action must be extend or deduct." });
  if (!Number.isInteger(amount) || amount < 1 || amount > (unit === "days" ? 3650 : 24 * 365))
    return res.status(400).json({ error: "Enter a whole number of " + unit + " (at least 1)." });
  const user = db.prepare("SELECT * FROM users WHERE id=? AND role='user'").get(Number(req.params.id));
  if (!user) return res.status(404).json({ error: "User not found." });
  const delta = amount * (unit === "days" ? DAY : HOUR);
  let newExpiry;
  if (action === "extend") {
    newExpiry = Math.max(now(), user.access_expires_at) + delta; // expired accounts restart from now
  } else {
    newExpiry = user.access_expires_at - delta;
    if (newExpiry < now()) newExpiry = now(); // deducting more than remains simply expires the account
  }
  db.prepare("UPDATE users SET access_expires_at=? WHERE id=?").run(newExpiry, user.id);
  if (newExpiry <= now()) db.prepare("DELETE FROM sessions WHERE user_id=?").run(user.id);
  logAdmin(req.user.id, user.id, "time." + action, `${amount} ${unit}`);
  res.json({ ok: true, accessExpiresAt: newExpiry });
});
app.post("/api/admin/users/:id/ban", requireAuth, requireAdmin, (req, res) => {
  const banned = !!req.body.banned;
  const reason = String(req.body.reason || "").trim().slice(0, 200);
  const user = db.prepare("SELECT * FROM users WHERE id=? AND role='user'").get(Number(req.params.id));
  if (!user) return res.status(404).json({ error: "User not found." });
  if (banned) {
    db.prepare("UPDATE users SET banned=1, ban_reason=?, banned_at=? WHERE id=?").run(reason || null, now(), user.id);
    db.prepare("DELETE FROM sessions WHERE user_id=?").run(user.id); // sign them out immediately
  } else {
    db.prepare("UPDATE users SET banned=0, ban_reason=NULL, banned_at=NULL WHERE id=?").run(user.id);
  }
  logAdmin(req.user.id, user.id, banned ? "user.ban" : "user.unban", reason);
  res.json({ ok: true, banned });
});

app.get("/api/admin/log", requireAuth, requireAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT l.id,l.action,l.detail,l.created_at,u.username AS target
    FROM admin_log l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.id DESC LIMIT 30
  `).all();
  res.json({ log: rows });
});

app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));
app.use("/api", (req, res) => res.status(404).json({ error: "Not found." })); // unmatched API routes get a real 404 instead of the SPA's index.html
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html"))); // client-side (hash) routing handles everything else, including an unknown page
app.listen(PORT, () => console.log(`JavaVerse running at http://localhost:${PORT}`));
