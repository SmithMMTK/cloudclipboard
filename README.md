# CloudClipboard

A small, personal-use cloud clipboard: paste text or import UTF-8 TXT, HTML, and
Markdown files, then share a link and an automatically generated 8-digit PIN.

[Open CloudClipboard](https://smithmmtk.github.io/cloudclipboard/) ·
[Worker-hosted fallback](https://cloudclipboard.smithmmtk.workers.dev)

The static frontend is published to GitHub Pages. A Cloudflare Worker and D1
database handle storage, PIN checks, expiry, downloads, and deletion. The Worker
can also serve the same frontend as a fallback.

## Features and boundaries

- Maximum content size: 256 KiB measured in UTF-8 bytes.
- Expiry: 1 hour, 24 hours (default), or 7 days.
- Random clip IDs and server-verified PINs; neither PINs nor deletion tokens are
  stored in plaintext in D1.
- Raw and download URLs are signed bearer links valid for at most 15 minutes.
  Anyone with a valid direct URL can read the clip without its PIN. Unlock the
  share URL again to generate fresh direct links.
- HTML is returned as plain text by the raw API. HTML and Markdown previews are
  sanitized, sandboxed, and cannot run scripts or load external resources.
- Persistent browser storage contains recent clip metadata and creator tokens,
  not content or PINs. A creator's PIN is remembered in tab-scoped session
  storage, including across refreshes and same-tab navigation. Use **ดู PIN** in
  the recent list or the owner controls on the unlock/reader page to see it again.
- If that tab's PIN is unavailable, the creator can issue a new PIN using the
  creator token stored in the same browser. The share URL is unchanged; the old
  PIN stops working, but already-issued direct links remain valid until their
  expiry (at most 15 minutes). Recipients cannot reset a PIN. Clearing persistent
  browser storage loses creator recovery and deletion rights.
- Expiry is enforced on every read, and expired records are cleaned up hourly.
- Rate limits: 20 creates/hour/IP, 200 creates/day/account, 60 unlocks/hour/IP,
  20 unlocks/15 minutes/clip, 120 raw/download requests/minute/IP, and PIN resets
  limited to 20/hour/IP and 5/hour/clip.
- Rate-limit records use keyed IP digests rather than raw IP addresses. Request
  logging is disabled in this project's Worker configuration.
- This is **not end-to-end encryption**. Do not use it to share passwords,
  credentials, or sensitive personal information.
- Expiry blocks further API access immediately, but cannot revoke a copy already
  downloaded. Database backups may retain deleted data according to Cloudflare's
  retention policy.

## Local development

Requires Node.js 24 and npm.

```sh
npm ci
npm run dev
```

Open `http://127.0.0.1:8787`. Development uses a local D1 database and a
development-only signing key; it does not write clips to the remote database.

```sh
npm run lint
npm test
npx playwright install chromium
npm run test:e2e
```

## Cloudflare deployment

Authenticate using the Cloudflare CLI, create a D1 database, and update
`database_id` in `wrangler.jsonc`. Never add credentials to this repository.

```sh
npx wrangler login
npx wrangler d1 create cloudclipboard --location apac
npx wrangler d1 migrations apply cloudclipboard --remote
npx wrangler secret put CLIP_SECRET
npm run deploy
```

Use a randomly generated secret with at least 32 bytes of entropy. Rotation
invalidates existing clip PIN hashes, deletion tokens, and direct links.

Set `APP_ORIGIN` to the exact GitHub Pages origin (without a path). The Worker's
own origin is also allowed. CORS is not authentication: non-browser API clients
can call this API and are subject to the same rate and size limits.

Set the public Worker URL in `config.json` under `apiBaseUrl`, then rebuild and
redeploy. `CLIPBOARD_API_URL` overrides this value at build time.

## GitHub Pages

Enable Pages with **GitHub Actions** as the publishing source. Pushing to `main`
runs `.github/workflows/pages.yml`, checks the project, builds a standalone
`dist/index.html`, and publishes it. Query-string routing (`?clip=...`) works
without custom 404 rules and supports both project and custom-domain Pages sites.

This project does not enable any paid plans. Free-tier usage limits still apply.
GitHub Pages is for personal/project use, not commercial SaaS hosting.
