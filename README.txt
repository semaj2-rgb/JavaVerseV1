JAVAVERSE (COMBINED) — LEARNING SITE + ACCOUNTS + PROFILE + ADMIN PANEL
=========================================================================

WHAT'S INSIDE
- Overview dashboard, 12 lessons, a real built-in Java IDE (see below), 6 practice
  challenges, a 3-level quick quiz (10 questions per level), 6 mini projects.
- Sign in / create account, key generator, access periods (1 day, 30 days, 12
  months), 180-entry searchable Java concepts library (Math.pow, Math.sqrt, etc.),
  now browsable A-Z with a letter rail.
- My profile page (account details, plan, access expiry, days left, change password).
- Admin panel (sidebar section visible to the admin only):
    Dashboard      - user/key statistics + recent admin activity log
    Key generator  - create 1-10 single-use keys at a time; revoke unused keys
    Users          - search/filter users, then "Manage" a user to:
                       * EXTEND or DEDUCT access time (hours or days, or quick buttons)
                       * BAN / UNBAN the account (optional reason shown to the user)
- A floating "back to top" button with a scroll-progress ring, a few deliberate
  motion touches around the site (orbiting hero rings, floating chips, nav/quiz
  feedback), an original logo mark, and a footer credit with social links.

BUILT-IN JAVA IDE (code playground)
- The playground is a real, small IDE: a file tree (create files and folders,
  delete files), a code editor, an optional stdin box, and a Run button that
  actually compiles and runs your Java with a real JDK on the server
  (javac + java), not a canned demo.
- Requires a JDK on the server's PATH. The app detects this on startup and the
  playground shows a clear banner either way ("Real Java compiler connected" or
  "Java compiler not installed on this server"). See LOCAL SETUP and DEPLOYING
  ONLINE below for how to get a JDK in place.
- Limits, for safety and reliability: 15s to compile / 10s to run per attempt,
  max 40 files / 300KB per project / 60KB per file, output capped at 20,000
  characters, and a per-account rate limit (40 runs per 5 minutes). Each run
  happens in its own temporary folder that is deleted immediately after.
- Keep every class in Java's default package (no "package" statements) — this
  browser IDE does not support package folders. Give each file's public class
  the same name as the file, e.g. Helper.java -> public class Helper.
- This executes arbitrary code submitted by signed-in users. It is meant for a
  trusted classroom/small-site setting, not a public, anonymous-signup service.
  For anything higher-stakes, run the server as a low-privilege user and/or
  inside its own container (the included Dockerfile already isolates it from
  your host), since this project does not add OS-level sandboxing (seccomp,
  gVisor, etc.) beyond process timeouts and temp-folder isolation.
- Each account's project (files/folders) is saved in that browser's local
  storage, like the rest of the learning progress — it is not synced to the
  server or to other devices.

NOTES ON BEHAVIOUR
- The "Java reference" cheat-sheet page of the original JavaVerse was merged into the
  "Java concepts" page (the concept library covers the same topics in more depth).
- Lessons, quiz, challenges and concepts are served by the backend only to signed-in
  users with active access (protected/ folder). Expired or banned users cannot read
  them, even by guessing the file URLs.
- Banning signs the user out immediately and blocks sign-in. Unbanning keeps their
  remaining time unchanged.
- Deducting more time than remains expires the account right away (and signs the user
  out). Extending an expired account restarts the clock from now.
- Learning progress (lessons, challenges, quiz best score per level, and the IDE
  project) is saved in the browser, per account. Progress saved before this update
  (a single quiz score) is migrated automatically into the new per-level scores.
- Existing databases from JavaVerse Online are upgraded automatically on start
  (new columns: banned, ban_reason, banned_at, last_login_at; new table: admin_log).

LOCAL SETUP (Windows / VS Code)
1. Install Node.js 20 or newer from https://nodejs.org/
2. Install a JDK (e.g. Eclipse Temurin 21) from https://adoptium.net/ so the code
   playground's Run button works, and make sure "javac" is on your PATH (the
   Adoptium installer offers to do this — tick that option). Without this step
   the site still runs, but Run will show "Java compiler not installed."
3. Open this folder in VS Code and open a terminal here.
4. Copy .env.example to .env   (PowerShell: Copy-Item .env.example .env)
5. Edit .env:
   - SESSION_SECRET: random secret, 32+ characters
   - ADMIN_PASSWORD: unique password, 12+ characters (the server refuses the example one)
   - optionally change ADMIN_USERNAME
6. npm install
7. npm start
8. Open http://localhost:3000 and sign in with ADMIN_USERNAME / ADMIN_PASSWORD.
9. Admin panel -> Key generator -> generate a key -> give it to a user.
10. The user opens "Create account" and pastes the key. Each key works once.

FILES
  server.js                 backend (accounts, keys, admin API, protected content,
                             and the Java IDE's compile/run endpoint)
  protected/learn-data.js   lessons, samples, challenges, quiz levels, projects (auth required)
  protected/java-reference.js  concept library (auth required)
  public/index.html, style.css, app.js   the website
  Dockerfile, .dockerignore  optional container build that includes a JDK

DEPLOYING ONLINE
Option A — Docker (recommended, includes a JDK so the IDE's Run button works):
1. docker build -t javaverse .
2. docker run -d -p 3000:3000 --env-file .env -v javaverse_data:/app/data javaverse
   (set DB_PATH=/app/data/javaverse.sqlite in your .env so the volume persists it)
3. Put a reverse proxy with HTTPS in front of it (e.g. Caddy, Nginx, or your host's
   built-in TLS), and set NODE_ENV=production so session cookies are marked secure.
   Most container hosts (Render, Railway, Fly.io, a VPS with Docker, etc.) can build
   straight from this Dockerfile.

Option B — Plain Node host (example: Render "Web Service", no Docker):
1. Upload the project to a private GitHub repo EXCEPT .env, node_modules and data.
2. Render -> New Web Service. Build: npm install. Start: npm start.
3. Environment variables: NODE_ENV=production, SESSION_SECRET, ADMIN_USERNAME,
   ADMIN_PASSWORD, DB_PATH=/var/data/javaverse.sqlite
4. Add a persistent disk mounted at /var/data so accounts survive redeploys.
5. This option has NO JDK installed, so the code playground's Run button will show
   "Java compiler not installed on this server" until you either switch to Option A
   or add a JDK to the host yourself. Everything else (accounts, lessons, quiz,
   concepts, admin panel) works fine either way.
6. Use HTTPS (cookies are marked secure in production). Test: sign up, ban, unban,
   extend, deduct, a second attempt to use the same key, and a Run in the playground.

PRE-LAUNCH CHECKLIST (status as of this update)
- Privacy policy / Terms pages: NOT added — you'll need to write and link these yourself
  (what data you collect, how long accounts/keys are kept, who to contact).
- API keys off the front end: done — admin credentials and the session secret only ever
  live server-side in .env.
- Force HTTPS: done — Render serves HTTPS automatically, and in production the server
  also redirects any plain-HTTP request to HTTPS as a backup.
- Cookie banner: done — a small one-time notice about the single sign-in cookie.
- Meta title, description: done, in public/index.html's <head>.
- Social preview image (Open Graph/Twitter image): done — public/social-preview.png,
  wired up with og:/twitter: meta tags.
- Favicon: done — public/favicon.png (+32/64px sizes), a static <link rel="icon">.
- Sitemap, robots.txt: done, but deliberately minimal — everything except the sign-in
  screen requires an account with active access, so there's nothing else public for a
  crawler to index.
- Alt text on images / compress images: mostly not applicable — the UI uses emoji/SVG
  icons rather than photos, so there's little to add alt text to.
- Load speed: no framework, no build step, small file sizes — should be fast by default.
- Color contrast, test on mobile, broken links: NOT automatically verified — these need
  a manual pass (or a tool like Lighthouse) since they depend on how the rendered page
  actually looks, which isn't something this update checked.
- Custom 404 page: partially done — unmatched /api/... requests now get a real JSON 404
  instead of silently returning the app shell. The site itself is a single-page app with
  hash-based routes, so there's no separate "page not found" URL to design for.
- Form validation: already present (signup/signin validate on both the client and server).
- Spam protection: already present (rate limiting on auth and the IDE's Run endpoint).
- Analytics: NOT added — this needs your own analytics account/tracking ID, so it's
  left for you to wire in (e.g. a single script tag in index.html's <head>).
- One clear call to action: already present (Sign in / Create account on the auth screen).

LIMITATIONS
- No email verification, password-reset emails, payments, or multi-factor authentication.
- The admin password is changed in .env (restart the server to apply).
- The built-in IDE supports single-package Java projects only (no "package" statements)
  and has the limits listed above under BUILT-IN JAVA IDE.
- This is a starter, not a formal security audit.


AUTHENTICATION ADDITIONS
------------------------
Google OAuth callback: https://YOUR-DOMAIN/auth/google/callback
Facebook OAuth callback: https://YOUR-DOMAIN/auth/facebook/callback
Set PUBLIC_BASE_URL to the exact public HTTPS origin (no trailing slash), plus GOOGLE_CLIENT_ID,
GOOGLE_CLIENT_SECRET, FACEBOOK_CLIENT_ID, FACEBOOK_CLIENT_SECRET, and optionally FACEBOOK_API_VERSION.
New social accounts must provide an unused access key; existing accounts can sign in with a provider
only when the provider returns the same email address. Google email must be marked verified.

Password reset email uses the Resend email API. Set RESEND_API_KEY and SMTP_FROM (a verified sender).
The reset token is stored hashed, expires in 30 minutes, and is single-use. Password reset invalidates
all active sessions for that account. Never put provider secrets or the Resend API key in frontend files.
Configure all secrets in Render Environment, not in source control. Keep a persistent disk mounted for DB_PATH.
