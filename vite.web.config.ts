import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

export function browserBoundary(): Plugin {
  const forbiddenImport = (id: string) => isBuiltin(id) || /^(?:node:|electron(?:\/|$)|better-sqlite3(?:\/|$))/.test(id);
  const forbiddenModule = (id: string) => /(?:__vite-browser-external|\/src\/(?:main|preload)\/|\/src\/platform\/windows\/|\/src\/platform\/credential-provider\.|\/node_modules\/(?:electron|better-sqlite3)\/)/.test(id.replaceAll("\\", "/"));
  return {
    name: "folio-web-browser-boundary",
    enforce: "pre",
    resolveId(id, importer) {
      if (forbiddenImport(id)) this.error(`Forbidden Web import: ${id} (${importer})`);
    },
    generateBundle(_, bundle) {
      for (const id of this.getModuleIds()) {
        if (forbiddenImport(id) || forbiddenModule(id)) this.error(`Forbidden Web module: ${id}`);
      }
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const id of [...chunk.imports, ...chunk.dynamicImports])
          if (!Object.hasOwn(bundle, id)) this.error(`Nonlocal Web chunk: ${id}`);
      }
    },
  };
}

function webPwa(): Plugin {
  const read = (name: string) => readFileSync(new URL(`./web/${name}`, import.meta.url));
  return {
    name: "folio-web-pwa",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler: () => [{ tag: "link", attrs: { rel: "manifest", href: "./manifest.webmanifest" }, injectTo: "head" }],
    },
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        for (const name of ["manifest.webmanifest", "icon-192.png", "icon-512.png"]) {
          this.emitFile({ type: "asset", fileName: name, source: read(name) });
        }
        // The final bundle includes dynamic imports and their CSS/other assets.
        const entries = Object.keys(bundle).sort().map((name) => {
          const item = bundle[name];
          const hash = createHash("sha256").update(item.type === "chunk" ? item.code : item.source);
          return [name, `sha256-${hash.digest("base64")}`];
        });
        const source = read("service-worker.js");
        const version = createHash("sha256").update(source).update(JSON.stringify(entries)).digest("hex");
        this.emitFile({ type: "asset", fileName: "sw.js",
          source: `const PRECACHE = ${JSON.stringify({ version, entries })};\n${source}` });
      },
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL("./web", import.meta.url)),
  base: "./",
  publicDir: false,
  plugins: [browserBoundary(), react(), webPwa()],
  build: {
    outDir: fileURLToPath(new URL("./dist/web", import.meta.url)),
    emptyOutDir: true,
    target: ["chrome111", "safari16.4"],
  },
});
