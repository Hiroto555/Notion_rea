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

export default defineConfig({
  root: fileURLToPath(new URL("./web", import.meta.url)),
  base: "./",
  publicDir: false,
  plugins: [browserBoundary(), react()],
  build: {
    outDir: fileURLToPath(new URL("./dist/web", import.meta.url)),
    emptyOutDir: true,
    target: ["chrome111", "safari16.4"],
  },
});
