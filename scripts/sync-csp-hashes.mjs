#!/usr/bin/env node
// Mantiene el script-src del CSP en vercel.json sincronizado con los <script>
// inline que Astro emite al build. Si cambia el bootstrap de astro-island
// (p. ej. al actualizar astro o @astrojs/react) el hash cambia y este script
// lo refleja en vercel.json.
//
// Modos:
//   node scripts/sync-csp-hashes.mjs           → reescribe vercel.json si hace falta
//   node scripts/sync-csp-hashes.mjs --check   → falla si vercel.json no coincide
//
// Postbuild lo ejecuta automáticamente. En CI (CI=true) entra en modo check
// implícito para impedir deploys con hashes desincronizados.

import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");
const DIST = join(ROOT, "dist");
const VERCEL_JSON = join(ROOT, "vercel.json");

const KEYWORDS = ["'self'", "'wasm-unsafe-eval'"];
const args = new Set(process.argv.slice(2));
const CHECK = args.has("--check") || process.env.CI === "true" || process.env.CI === "1";

function walkHtml(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkHtml(full, out);
    else if (st.isFile() && entry.endsWith(".html")) out.push(full);
  }
  return out;
}

// Tipos cuyo contenido el navegador ejecuta como JS — los únicos que cuentan
// para script-src del CSP. JSON-LD (application/ld+json), JSON puro y demás
// quedan fuera porque el navegador los trata como datos.
const EXECUTABLE_TYPES = new Set([
  "",
  "text/javascript",
  "application/javascript",
  "application/ecmascript",
  "module"
]);

function extractInlineScripts(html) {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const bodies = [];
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    if (/\bsrc=/i.test(attrs)) continue;
    const typeMatch = attrs.match(/\btype\s*=\s*["']([^"']+)["']/i);
    const type = (typeMatch ? typeMatch[1] : "").trim().toLowerCase();
    if (!EXECUTABLE_TYPES.has(type)) continue;
    bodies.push(m[2]);
  }
  return bodies;
}

function sha256(body) {
  return "'sha256-" + createHash("sha256").update(body).digest("base64") + "'";
}

function parseDirectives(csp) {
  return csp.split(";").map((d) => d.trim()).filter(Boolean);
}

function getScriptSrcHashes(csp) {
  const dir = parseDirectives(csp).find((d) => /^script-src\s/i.test(d));
  if (!dir) return new Set();
  return new Set(
    dir
      .split(/\s+/)
      .slice(1)
      .filter((t) => /^'sha(256|384|512)-/.test(t))
  );
}

function rewriteScriptSrc(csp, tokens) {
  // Reescribe únicamente la directiva script-src, conservando el resto.
  const directives = parseDirectives(csp);
  let found = false;
  const next = directives.map((d) => {
    if (!/^script-src\s/i.test(d)) return d;
    found = true;
    return "script-src " + tokens.join(" ");
  });
  if (!found) next.unshift("script-src " + tokens.join(" "));
  return next.join("; ");
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function fail(msg) {
  console.error("[csp] " + msg);
  process.exit(1);
}

let dist;
try {
  dist = statSync(DIST);
} catch {
  fail("dist/ no existe. Ejecuta `npm run build` antes.");
}
if (!dist.isDirectory()) fail("dist/ no es un directorio.");

const htmlFiles = walkHtml(DIST);
if (htmlFiles.length === 0) fail("dist/ no contiene HTML — algo falló en el build.");

const hashes = new Set();
for (const file of htmlFiles) {
  const html = readFileSync(file, "utf8");
  for (const body of extractInlineScripts(html)) hashes.add(sha256(body));
}

const tokens = [...KEYWORDS, ...[...hashes].sort()];

const raw = readFileSync(VERCEL_JSON, "utf8");
// Detectar EOL para no churnear el archivo en Windows.
const eol = raw.includes("\r\n") ? "\r\n" : "\n";
const config = JSON.parse(raw);

const headerBlock = config.headers?.find((h) => h.source === "/(.*)");
if (!headerBlock) fail("No encuentro el bloque de headers para /(.*) en vercel.json.");

const cspHeader = headerBlock.headers.find((h) => h.key === "Content-Security-Policy");
if (!cspHeader) fail("No encuentro el header Content-Security-Policy en vercel.json.");

const presentHashes = getScriptSrcHashes(cspHeader.value);
const inSync = setsEqual(presentHashes, hashes);
const plural = hashes.size === 1 ? "" : "es";

if (inSync) {
  console.log("[csp] vercel.json ya está sincronizado (" + hashes.size + " hash" + plural + " inline).");
  process.exit(0);
}

const missing = [...hashes].filter((h) => !presentHashes.has(h));
const extra = [...presentHashes].filter((h) => !hashes.has(h));

if (CHECK) {
  console.error("[csp] vercel.json desincronizado.");
  if (missing.length) {
    console.error("Faltan en script-src:");
    for (const h of missing.sort()) console.error("  + " + h);
  }
  if (extra.length) {
    console.error("Sobran en script-src:");
    for (const h of extra.sort()) console.error("  - " + h);
  }
  console.error("Ejecuta `npm run csp:sync` y commitea el cambio.");
  process.exit(1);
}

cspHeader.value = rewriteScriptSrc(cspHeader.value, tokens);
const nextRaw = JSON.stringify(config, null, 2).replace(/\n/g, eol) + eol;
writeFileSync(VERCEL_JSON, nextRaw);
console.log("[csp] vercel.json actualizado (" + hashes.size + " hash" + plural + " inline desde " + htmlFiles.length + " HTML).");
