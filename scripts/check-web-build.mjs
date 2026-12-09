import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const directory = resolve(process.argv[2] || "dist/web");
const html = readFileSync(resolve(directory, "index.html"), "utf8");
const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
assert.ok(csp, "Web entry needs a CSP");
const directives = Object.fromEntries(csp.split(";").map((value) => value.trim().split(/\s+/, 2)));
assert.equal(directives["script-src"], "'self'");
assert.equal(directives["object-src"], "'none'");
assert.equal(directives["base-uri"], "'none'");
assert.equal(directives["connect-src"], "'none'");
assert.match(csp, /(?:^|; )img-src 'self' data: blob:(?:;|$)/);
assert.doesNotMatch(html, /folio-asset:|localhost|127\.0\.0\.1|rel="manifest"/);
const refs = [...html.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="([^"]+)"/gi)].map((m) => m[1]);
assert.ok(refs.some((ref) => ref.endsWith(".js")) && refs.some((ref) => ref.endsWith(".css")));
for (const mount of ["/", "/products/folio/"]) {
  const base = new URL(mount, "https://folio.invalid");
  for (const ref of refs) {
    assert.match(ref, /^\.\/assets\//, "Assets must be mount-relative");
    const url = new URL(ref, base);
    assert.equal(url.origin, base.origin);
    assert.ok(url.pathname.startsWith(base.pathname));
    assert.ok(statSync(resolve(directory, url.pathname.slice(mount.length))).isFile());
  }
}
execFileSync(process.execPath, ["scripts/check-local-assets.mjs", directory], { stdio: "inherit" });
console.log("PASS: Web CSP, root/subpath entry assets, and local dependencies");
