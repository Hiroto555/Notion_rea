import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const directory = resolve(process.argv[2] || "dist/web");
const html = readFileSync(resolve(directory, "index.html"), "utf8");
const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
assert.ok(csp, "Web entry needs a CSP");
const directives = Object.fromEntries(csp.split(";").map((value) => value.trim().split(/\s+/, 2)));
assert.equal(directives["script-src"], "'self'");
assert.equal(directives["object-src"], "'none'");
assert.equal(directives["base-uri"], "'none'");
assert.equal(directives["connect-src"], "'none'");
assert.equal(directives["worker-src"], "'self'");
assert.equal(directives["manifest-src"], "'self'");
assert.match(csp, /(?:^|; )img-src 'self' data: blob:(?:;|$)/);
assert.doesNotMatch(html, /folio-asset:|localhost|127\.0\.0\.1/);
assert.match(html, /Content-Security-Policy[\s\S]*<link rel="manifest" href="\.\/manifest\.webmanifest">/);
const refs = [...html.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="([^"]+)"/gi)].map((m) => m[1]);
assert.ok(refs.some((ref) => ref.endsWith(".js")) && refs.some((ref) => ref.endsWith(".css")));

const worker = readFileSync(resolve(directory, "sw.js"), "utf8");
const [, configuration, source] = /^const PRECACHE = (.+);\n([\s\S]+)$/.exec(worker) ?? [];
assert.ok(configuration && source, "Missing generated Service Worker precache");
const { version, entries } = JSON.parse(configuration);
const files = readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter((file) => file.isFile())
  .map((file) => relative(directory, resolve(file.parentPath, file.name)).split(sep).join("/"))
  .filter((file) => file !== "sw.js").sort();
assert.deepEqual(entries.map(([name]) => name), files, "Precache must cover exactly the shipped shell and chunks");
assert.ok(files.filter((name) => name.endsWith(".js")).length > 1, "Expected code-split Web chunks");
assert.equal(version, createHash("sha256").update(source).update(JSON.stringify(entries)).digest("hex"));
for (const [name, integrity] of entries) {
  assert.match(name, /^(?:index\.html|manifest\.webmanifest|icon-\d+\.png|assets\/[\w.-]+)$/);
  const content = readFileSync(resolve(directory, name));
  assert.equal(integrity, `sha256-${createHash("sha256").update(content).digest("base64")}`, name);
}

const manifest = JSON.parse(readFileSync(resolve(directory, "manifest.webmanifest"), "utf8"));
assert.equal(manifest.display, "standalone");
assert.deepEqual(manifest.icons.map((icon) => icon.sizes).sort(), ["192x192", "512x512"]);
for (const mount of ["/", "/products/folio/"]) {
  const base = new URL(mount, "https://folio.invalid");
  for (const field of ["id", "start_url", "scope"]) assert.equal(new URL(manifest[field], base).href, base.href);
  for (const ref of [...refs, "./sw.js", ...manifest.icons.map((icon) => icon.src)]) {
    assert.match(ref, /^\.\//, "Assets must be mount-relative");
    const url = new URL(ref, base);
    assert.equal(url.origin, base.origin);
    assert.ok(url.pathname.startsWith(base.pathname));
    assert.ok(statSync(resolve(directory, url.pathname.slice(mount.length))).isFile());
  }
}
for (const icon of manifest.icons) {
  const png = readFileSync(resolve(directory, icon.src));
  assert.equal(icon.type, "image/png");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, icon.sizes);
}
execFileSync(process.execPath, ["scripts/check-local-assets.mjs", directory], { stdio: "inherit" });
console.log("PASS: Web CSP, root/subpath PWA, versioned precache integrity, and local dependencies");
