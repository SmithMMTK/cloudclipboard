interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  CLIP_SECRET: string;
  APP_ORIGIN: string;
  ENVIRONMENT?: string;
}

interface Clip {
  id: string;
  title: string;
  format: "txt" | "html" | "md";
  content: string;
  pin_hash: string;
  delete_hash: string;
  created_at: number;
  expires_at: number;
}

const MAX_BYTES = 256 * 1024;
const LINK_SECONDS = 15 * 60;
const encoder = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfter?: number,
  ) {
    super(message);
  }
}

function hmacKey(secret: string) {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    keys.set(secret, key);
  }
  return key;
}

async function sign(secret: string, value: string) {
  const digest = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    encoder.encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function verify(secret: string, value: string, signature: string) {
  if (!/^[a-f0-9]{64}$/.test(signature)) return false;
  const bytes = Uint8Array.from(signature.match(/../g)!, (part) =>
    parseInt(part, 16),
  );
  return crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    bytes,
    encoder.encode(value),
  );
}

function randomToken(length: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomPin() {
  const values = new Uint32Array(1);
  do {
    crypto.getRandomValues(values);
  } while (values[0] >= 4_200_000_000);
  return (values[0] % 100_000_000).toString().padStart(8, "0");
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

async function rateLimit(
  env: Env,
  key: string,
  limit: number,
  windowSeconds: number,
) {
  const now = nowSeconds();
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, hits, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       hits = CASE WHEN reset_at <= ? THEN 1 ELSE hits + 1 END,
       reset_at = CASE WHEN reset_at <= ? THEN excluded.reset_at ELSE reset_at END
     RETURNING hits, reset_at`,
  )
    .bind(key, now + windowSeconds, now, now)
    .first<{ hits: number; reset_at: number }>();
  if (!row || row.hits > limit) {
    throw new HttpError(
      429,
      "Too many requests. Please try again later.",
      Math.max(1, (row?.reset_at ?? now + windowSeconds) - now),
    );
  }
}

async function readJson(request: Request) {
  if (!request.headers.get("content-type")?.includes("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json.");
  }
  const advertised = Number(request.headers.get("content-length"));
  if (advertised > MAX_BYTES * 6 + 4096) {
    throw new HttpError(413, "Request is too large.");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "A JSON request body is required.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BYTES * 6 + 4096) {
      await reader.cancel();
      throw new HttpError(413, "Request is too large.");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Invalid JSON request.");
  }
}

async function findClip(env: Env, id: string) {
  const clip = await env.DB.prepare(
    "SELECT * FROM clips WHERE id = ? AND expires_at > ?",
  )
    .bind(id, nowSeconds())
    .first<Clip>();
  if (!clip) {
    throw new HttpError(
      404,
      "Clip not found. It may have expired or been deleted.",
    );
  }
  return clip;
}

async function accessResult(clip: Clip, request: Request, env: Env) {
  const expires = Math.min(nowSeconds() + LINK_SECONDS, clip.expires_at);
  const signature = await sign(env.CLIP_SECRET, `access:${clip.id}:${expires}`);
  const query = `expires=${expires}&signature=${signature}`;
  const base = new URL(request.url).origin;
  return {
    id: clip.id,
    title: clip.title,
    format: clip.format,
    content: clip.content,
    expiresAt: clip.expires_at,
    directExpiresAt: expires,
    rawUrl: `${base}/raw/${clip.id}?${query}`,
    downloadUrl: `${base}/download/${clip.id}?${query}`,
  };
}

async function route(request: Request, env: Env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/health" && request.method === "GET") {
    return json({ status: env.CLIP_SECRET && env.DB ? "ok" : "unconfigured" });
  }
  if (!env.CLIP_SECRET) {
    throw new HttpError(503, "Service is not configured.");
  }
  const address =
    request.headers.get("CF-Connecting-IP") ??
    (env.ENVIRONMENT === "development" ? "development" : "unknown");
  const ipKey = (await sign(env.CLIP_SECRET, `ip:${address}`)).slice(0, 32);

  if (path === "/api/clips" && request.method === "POST") {
    await rateLimit(env, `create:${ipKey}`, 20, 3600);
    const data = await readJson(request);
    if (typeof data.content !== "string" || data.content.trim().length === 0) {
      throw new HttpError(400, "Enter some content first.");
    }
    if (encoder.encode(data.content).byteLength > MAX_BYTES) {
      throw new HttpError(413, "Clips must not exceed 256 KiB.");
    }
    if (
      typeof data.format !== "string" ||
      !["txt", "html", "md"].includes(data.format)
    ) {
      throw new HttpError(400, "Supported formats are txt, html, and md.");
    }
    if (
      typeof data.ttlSeconds !== "number" ||
      ![3600, 86400, 604800].includes(data.ttlSeconds)
    ) {
      throw new HttpError(
        400,
        "Choose an expiry of 1 hour, 24 hours, or 7 days.",
      );
    }
    if (
      data.title !== undefined &&
      (typeof data.title !== "string" || data.title.length > 120)
    ) {
      throw new HttpError(400, "Title must not exceed 120 characters.");
    }
    await rateLimit(env, "create:global", 200, 86400);
    const id = randomToken(16);
    const pin = randomPin();
    const deleteToken = randomToken(32);
    const created = nowSeconds();
    const clip: Clip = {
      id,
      title:
        String(data.title ?? "")
          .replace(/[\u0000-\u001f\u007f]/g, " ")
          .trim() || "Untitled clip",
      format: data.format as Clip["format"],
      content: data.content,
      pin_hash: await sign(env.CLIP_SECRET, `pin:${id}:${pin}`),
      delete_hash: await sign(env.CLIP_SECRET, `delete:${id}:${deleteToken}`),
      created_at: created,
      expires_at: created + data.ttlSeconds,
    };
    await env.DB.prepare(
      `INSERT INTO clips
       (id, title, format, content, pin_hash, delete_hash, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        clip.id,
        clip.title,
        clip.format,
        clip.content,
        clip.pin_hash,
        clip.delete_hash,
        clip.created_at,
        clip.expires_at,
      )
      .run();
    return json(
      { ...(await accessResult(clip, request, env)), pin, deleteToken },
      201,
    );
  }

  const resetMatch = path.match(/^\/api\/clips\/([A-Za-z0-9_-]{22})\/pin$/);
  if (resetMatch && request.method === "POST") {
    await rateLimit(env, `pin-reset:${ipKey}`, 20, 3600);
    const clip = await findClip(env, resetMatch[1]);
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
    if (
      !token ||
      !(await verify(
        env.CLIP_SECRET,
        `delete:${clip.id}:${token}`,
        clip.delete_hash,
      ))
    ) {
      throw new HttpError(403, "Only the creator can reset this PIN.");
    }
    await rateLimit(env, `pin-reset-clip:${clip.id}`, 5, 3600);
    let pin: string;
    let pinHash: string;
    do {
      pin = randomPin();
      pinHash = await sign(env.CLIP_SECRET, `pin:${clip.id}:${pin}`);
    } while (pinHash === clip.pin_hash);
    const [updated] = await env.DB.batch([
      env.DB.prepare(
        "UPDATE clips SET pin_hash = ? WHERE id = ? AND pin_hash = ? AND expires_at > ?",
      ).bind(pinHash, clip.id, clip.pin_hash, nowSeconds()),
      env.DB.prepare("DELETE FROM rate_limits WHERE key = ?").bind(
        `unlock-clip:${clip.id}`,
      ),
    ]);
    if (!updated.meta.changes) {
      throw new HttpError(409, "PIN changed. Please try again.");
    }
    return json({ id: clip.id, pin });
  }

  const unlockMatch = path.match(/^\/api\/clips\/([A-Za-z0-9_-]{22})\/unlock$/);
  if (unlockMatch && request.method === "POST") {
    const id = unlockMatch[1];
    await rateLimit(env, `unlock-ip:${ipKey}`, 60, 3600);
    await rateLimit(env, `unlock-clip:${id}`, 20, 900);
    const data = await readJson(request);
    if (typeof data.pin !== "string" || !/^\d{8}$/.test(data.pin)) {
      throw new HttpError(400, "Enter the 8-digit PIN.");
    }
    const clip = await findClip(env, id);
    if (
      !(await verify(env.CLIP_SECRET, `pin:${id}:${data.pin}`, clip.pin_hash))
    ) {
      throw new HttpError(401, "Incorrect PIN.");
    }
    return json(await accessResult(clip, request, env));
  }

  const deleteMatch = path.match(/^\/api\/clips\/([A-Za-z0-9_-]{22})$/);
  if (deleteMatch && request.method === "DELETE") {
    await rateLimit(env, `delete:${ipKey}`, 60, 3600);
    const clip = await findClip(env, deleteMatch[1]);
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
    if (
      !token ||
      !(await verify(
        env.CLIP_SECRET,
        `delete:${clip.id}:${token}`,
        clip.delete_hash,
      ))
    ) {
      throw new HttpError(403, "Only the creator can delete this clip.");
    }
    await env.DB.prepare("DELETE FROM clips WHERE id = ?").bind(clip.id).run();
    return new Response(null, { status: 204 });
  }

  const rawMatch = path.match(/^\/(raw|download)\/([A-Za-z0-9_-]{22})$/);
  if (rawMatch && request.method === "GET") {
    await rateLimit(env, `raw:${ipKey}`, 120, 60);
    const id = rawMatch[2];
    const expires = url.searchParams.get("expires") ?? "";
    const signature = url.searchParams.get("signature") ?? "";
    if (
      !/^\d{10}$/.test(expires) ||
      Number(expires) <= nowSeconds() ||
      !(await verify(env.CLIP_SECRET, `access:${id}:${expires}`, signature))
    ) {
      throw new HttpError(
        403,
        "Direct link is invalid or expired. Unlock the clip to get a new link.",
      );
    }
    const clip = await findClip(env, id);
    const headers = new Headers({
      "Content-Type":
        clip.format === "md"
          ? "text/markdown; charset=utf-8"
          : "text/plain; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    if (rawMatch[1] === "download") {
      const filename = `${clip.title.slice(0, 80)}.${clip.format}`;
      const encoded = encodeURIComponent(filename).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      headers.set(
        "Content-Disposition",
        `attachment; filename="clip.${clip.format}"; filename*=UTF-8''${encoded}`,
      );
    }
    return new Response(clip.content, { headers });
  }

  throw new HttpError(404, "Not found.");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isApi =
      /^\/(api|raw|download)(\/|$)/.test(url.pathname) ||
      url.pathname === "/health";
    if (!isApi && env.ASSETS) return env.ASSETS.fetch(request);
    const origin = request.headers.get("origin");
    const allowed = new Set([
      url.origin,
      ...env.APP_ORIGIN.split(",").map((value) => value.trim()),
    ]);
    if (env.ENVIRONMENT === "development") {
      allowed.add("http://127.0.0.1:8787");
      allowed.add("http://localhost:8787");
    }
    let response: Response;
    try {
      if (origin && !allowed.has(origin)) {
        throw new HttpError(403, "Origin is not allowed.");
      }
      if (request.method === "OPTIONS") {
        response = new Response(null, { status: 204 });
      } else {
        response = await route(request, env);
      }
    } catch (error) {
      if (error instanceof HttpError) {
        response = json({ error: error.message }, error.status);
        if (error.retryAfter) {
          response.headers.set("Retry-After", String(error.retryAfter));
        }
      } else {
        response = json(
          { error: "Service unavailable. Please try again." },
          503,
        );
      }
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
    headers.set("Vary", "Origin");
    if (origin && allowed.has(origin)) {
      headers.set("Access-Control-Allow-Origin", origin);
      headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      headers.set(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization",
      );
      headers.set("Access-Control-Expose-Headers", "Retry-After");
      headers.set("Access-Control-Max-Age", "600");
    }
    return new Response(response.body, {
      status: response.status,
      headers,
    });
  },
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    _context: ExecutionContext,
  ) {
    const now = nowSeconds();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM clips WHERE expires_at <= ?").bind(now),
      env.DB.prepare("DELETE FROM rate_limits WHERE reset_at <= ?").bind(now),
    ]);
  },
} satisfies ExportedHandler<Env>;
