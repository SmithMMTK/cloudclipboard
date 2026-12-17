import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const config = JSON.parse(await readFile("config.json", "utf8"));
const apiBaseUrl = process.argv.includes("--local")
  ? ""
  : (process.env.CLIPBOARD_API_URL ?? config.apiBaseUrl);
if (apiBaseUrl && !/^https?:\/\//.test(apiBaseUrl)) {
  throw new Error("apiBaseUrl must be an absolute HTTP(S) URL");
}
const result = await build({
  entryPoints: ["src/app.ts"],
  bundle: true,
  minify: true,
  write: false,
  target: "es2022",
  format: "iife",
  define: { __API_BASE_URL__: JSON.stringify(apiBaseUrl) },
  legalComments: "none",
});
const script = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const css = await readFile("src/styles.css", "utf8");
let html = await readFile("src/index.html", "utf8");
html = html
  .replace("/* APP_STYLES */", () => css)
  .replace("/* APP_SCRIPT */", () => script);
const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
  ([, code]) =>
    `'sha256-${createHash("sha256").update(code).digest("base64")}'`,
);
const connectSources = new Set(["'self'"]);
if (apiBaseUrl) connectSources.add(new URL(apiBaseUrl).origin);
const policy = [
  "default-src 'none'",
  `script-src ${hashes.join(" ")}`,
  "style-src 'unsafe-inline'",
  `connect-src ${[...connectSources].join(" ")}`,
  "img-src data: blob:",
  "frame-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
html = html.replace("APP_CSP", policy);
await mkdir("dist", { recursive: true });
await writeFile("dist/index.html", html);
await writeFile("dist/.nojekyll", "");
console.log(
  `Built standalone dist/index.html (${Buffer.byteLength(html)} bytes)`,
);
