import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

let mf;
let db;
let address = 0;
const origin = "https://owner.github.io";

before(async () => {
  const bundle = await build({
    entryPoints: ["worker/index.ts"],
    bundle: true,
    format: "esm",
    write: false,
    target: "es2022",
  });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-12-01",
      d1Databases: ["DB"],
      bindings: {
        CLIP_SECRET: "test-only-secret-not-for-deployment",
        APP_ORIGIN: origin,
      },
    }),
  );
  db = await mf.getD1Database("DB");
  const schema = await readFile("migrations/0001_init.sql", "utf8");
  for (const statement of schema.split(";").filter((part) => part.trim())) {
    await db.prepare(statement).run();
  }
});

after(async () => {
  await mf?.dispose();
});

function request(path, { method = "GET", body, headers = {}, ip } = {}) {
  return mf.dispatchFetch(`https://api.example${path}`, {
    method,
    headers: {
      Origin: origin,
      "CF-Connecting-IP": ip || `198.51.100.${++address}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function create(overrides = {}) {
  const response = await request("/api/clips", {
    method: "POST",
    body: {
      title: "Test note",
      content: "Hello สวัสดี\nsecond line",
      format: "txt",
      ttlSeconds: 86400,
      ...overrides,
    },
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}

test("a PIN unlocks exact Unicode content; stored hashes cannot be used as credentials", async () => {
  const clip = await create();
  const stored = await db
    .prepare("SELECT * FROM clips WHERE id = ?")
    .bind(clip.id)
    .first();
  assert.notEqual(stored.pin_hash, clip.pin);
  assert.notEqual(stored.delete_hash, clip.deleteToken);
  const wrong = await request(`/api/clips/${clip.id}/unlock`, {
    method: "POST",
    body: { pin: clip.pin === "00000000" ? "99999999" : "00000000" },
  });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.text()).includes(clip.content), false);
  const opened = await request(`/api/clips/${clip.id}/unlock`, {
    method: "POST",
    body: { pin: clip.pin },
  });
  assert.equal(opened.status, 200);
  const data = await opened.json();
  assert.equal(data.content, clip.content);
  assert.equal("pin" in data, false);
  assert.equal("deleteToken" in data, false);
});

test("PINs are scoped to a clip, and a public ID alone cannot read content", async () => {
  const first = await create();
  const second = await create();
  if (first.pin !== second.pin) {
    const wrongClip = await request(`/api/clips/${first.id}/unlock`, {
      method: "POST",
      body: { pin: second.pin },
    });
    assert.equal(wrongClip.status, 401);
  }
  const idOnly = await request(`/api/clips/${first.id}`);
  assert.equal(idOnly.status, 404);
  const rawIdOnly = await request(`/raw/${first.id}`);
  assert.equal(rawIdOnly.status, 403);
});

test("signed raw links return source, never execute uploaded HTML, and cannot be tampered with", async () => {
  const content = '<script>alert("unsafe")</script><h1>Title</h1>';
  const clip = await create({ content, format: "html" });
  const url = new URL(clip.rawUrl);
  const raw = await request(`${url.pathname}${url.search}`);
  assert.equal(raw.status, 200);
  assert.equal(await raw.text(), content);
  assert.match(raw.headers.get("content-type"), /^text\/plain/);
  assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
  assert.equal(raw.headers.get("cache-control"), "no-store");
  assert.match(raw.headers.get("content-security-policy"), /sandbox/);
  url.searchParams.set(
    "expires",
    String(Number(url.searchParams.get("expires")) + 3600),
  );
  const tampered = await request(`${url.pathname}${url.search}`);
  assert.equal(tampered.status, 403);
});

test("downloads preserve UTF-8 filenames and the original format", async () => {
  const clip = await create({
    title: 'โน้ต "แผนงาน"',
    format: "md",
    content: "# แผนงาน\n\n- เริ่มต้น",
  });
  const url = new URL(clip.downloadUrl);
  const response = await request(`${url.pathname}${url.search}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/markdown/);
  assert.match(response.headers.get("content-disposition"), /^attachment;/);
  assert.match(
    response.headers.get("content-disposition"),
    /filename\*=UTF-8''/,
  );
  assert.equal(await response.text(), clip.content);
});

test("expired clips cannot be unlocked or read through existing signed links", async () => {
  const clip = await create();
  await db
    .prepare("UPDATE clips SET expires_at = ? WHERE id = ?")
    .bind(Math.floor(Date.now() / 1000) - 1, clip.id)
    .run();
  const unlocked = await request(`/api/clips/${clip.id}/unlock`, {
    method: "POST",
    body: { pin: clip.pin },
  });
  assert.equal(unlocked.status, 404);
  const url = new URL(clip.rawUrl);
  const raw = await request(`${url.pathname}${url.search}`);
  assert.equal(raw.status, 404);
});

test("only a creator deletion token can revoke a clip and its signed URLs", async () => {
  const clip = await create();
  const rejected = await request(`/api/clips/${clip.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${clip.pin}` },
  });
  assert.equal(rejected.status, 403);
  const deleted = await request(`/api/clips/${clip.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${clip.deleteToken}` },
  });
  assert.equal(deleted.status, 204);
  const url = new URL(clip.rawUrl);
  const raw = await request(`${url.pathname}${url.search}`);
  assert.equal(raw.status, 404);
});

test("only the creator can issue a replacement PIN without changing the clip or its lifetime", async () => {
  const clip = await create();
  const other = await create();
  const path = `/api/clips/${clip.id}/pin`;
  for (const token of ["", clip.pin, other.deleteToken]) {
    const rejected = await request(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(rejected.status, 403);
  }
  const response = await request(path, {
    method: "POST",
    headers: { Authorization: `Bearer ${clip.deleteToken}` },
  });
  assert.equal(response.status, 200);
  const replacement = await response.json();
  assert.equal(replacement.id, clip.id);
  assert.notEqual(replacement.pin, clip.pin);
  assert.equal("content" in replacement, false);
  assert.equal("deleteToken" in replacement, false);
  const stored = await db
    .prepare("SELECT * FROM clips WHERE id = ?")
    .bind(clip.id)
    .first();
  assert.notEqual(stored.pin_hash, replacement.pin);
  assert.equal(stored.expires_at, clip.expiresAt);
  assert.equal(stored.content, clip.content);
  const oldPin = await request(`/api/clips/${clip.id}/unlock`, {
    method: "POST",
    body: { pin: clip.pin },
  });
  assert.equal(oldPin.status, 401);
  const newPin = await request(`/api/clips/${clip.id}/unlock`, {
    method: "POST",
    body: { pin: replacement.pin },
  });
  assert.equal(newPin.status, 200);
  const rawUrl = new URL(clip.rawUrl);
  const raw = await request(`${rawUrl.pathname}${rawUrl.search}`);
  assert.equal(raw.status, 200);
  const removed = await request(`/api/clips/${clip.id}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${clip.deleteToken}` },
  });
  assert.equal(removed.status, 204);
});

test("creator PIN recovery clears the clip lockout but cannot revive an expired clip", async () => {
  const clip = await create();
  for (let attempt = 0; attempt < 20; attempt++) {
    await request(`/api/clips/${clip.id}/unlock`, {
      method: "POST",
      body: { pin: clip.pin === "00000000" ? "99999999" : "00000000" },
    });
  }
  const locked = await request(`/api/clips/${clip.id}/unlock`, {
    method: "POST",
    body: { pin: clip.pin },
  });
  assert.equal(locked.status, 429);
  const recovered = await request(`/api/clips/${clip.id}/pin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${clip.deleteToken}` },
  });
  assert.equal(recovered.status, 200);
  const { pin } = await recovered.json();
  const opened = await request(`/api/clips/${clip.id}/unlock`, {
    method: "POST",
    body: { pin },
  });
  assert.equal(opened.status, 200);
  await db
    .prepare("UPDATE clips SET expires_at = ? WHERE id = ?")
    .bind(Math.floor(Date.now() / 1000) - 1, clip.id)
    .run();
  const expired = await request(`/api/clips/${clip.id}/pin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${clip.deleteToken}` },
  });
  assert.equal(expired.status, 404);
});

test("repeated authenticated PIN resets are rate limited", async () => {
  const clip = await create();
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await request(`/api/clips/${clip.id}/pin`, {
      method: "POST",
      headers: { Authorization: `Bearer ${clip.deleteToken}` },
    });
    assert.equal(response.status, 200);
  }
  const limited = await request(`/api/clips/${clip.id}/pin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${clip.deleteToken}` },
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
});

test("size limits count UTF-8 bytes, not just JavaScript string length", async () => {
  const response = await request("/api/clips", {
    method: "POST",
    body: {
      content: "ก".repeat(90_000),
      format: "txt",
      ttlSeconds: 86400,
    },
  });
  assert.equal(response.status, 413);
});

test("invalid formats, expiry, JSON, and content types are rejected", async () => {
  for (const overrides of [
    { format: "svg" },
    { format: { toString: "txt" } },
    { ttlSeconds: -1 },
    { ttlSeconds: "86400" },
    { content: " \n " },
    { title: "a".repeat(121) },
  ]) {
    const response = await request("/api/clips", {
      method: "POST",
      body: {
        content: "note",
        format: "txt",
        ttlSeconds: 86400,
        ...overrides,
      },
    });
    assert.equal(response.status, 400);
  }
  const wrongType = await request("/api/clips", {
    method: "POST",
    body: {},
    headers: { "Content-Type": "text/plain" },
  });
  assert.equal(wrongType.status, 415);
  const malformed = await mf.dispatchFetch("https://api.example/api/clips", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: '{"content":',
  });
  assert.equal(malformed.status, 400);
});

test("CORS permits the Pages origin but rejects unapproved websites", async () => {
  const allowed = await request("/api/clips", { method: "OPTIONS" });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), origin);
  const denied = await request("/api/clips", {
    method: "POST",
    body: { content: "blocked", format: "txt", ttlSeconds: 3600 },
    headers: { Origin: "https://untrusted.example" },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

test("concurrent wrong PIN attempts are rate limited with a retry time", async () => {
  const clip = await create();
  const results = await Promise.all(
    Array.from({ length: 22 }, () =>
      request(`/api/clips/${clip.id}/unlock`, {
        method: "POST",
        body: { pin: clip.pin === "00000000" ? "99999999" : "00000000" },
      }),
    ),
  );
  assert.equal(results.filter((result) => result.status === 401).length, 20);
  const limited = results.filter((result) => result.status === 429);
  assert.equal(limited.length, 2);
  assert.ok(Number(limited[0].headers.get("retry-after")) > 0);
});
