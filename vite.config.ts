import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

function productionCspPlugin(): Plugin {
  return {
    name: "folio-production-csp",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace(
        "connect-src 'self' ws://127.0.0.1:5173;",
        "connect-src 'self';",
      );
    },
  };
}

export default defineConfig({
  cacheDir: process.env.FOLIO_VITE_CACHE_DIR || undefined,
  plugins: [react(), productionCspPlugin()],
  base: "./",
  build: {
    outDir: "dist/renderer",
    chunkSizeWarningLimit: 550,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react-dom") || id.includes("node_modules/react/"))
            return "vendor-react";
          if (id.includes("node_modules/@tiptap/") || id.includes("node_modules/prosemirror-"))
            return "vendor-tiptap";
          if (id.includes("node_modules/lowlight") || id.includes("node_modules/highlight.js"))
            return "vendor-lowlight";
          if (id.includes("node_modules/lucide-react") || id.includes("node_modules/zod"))
            return "vendor-ui";
          if (id.includes("/src/database/"))
            return "feature-database";
          return undefined;
        },
      },
    },
  },
  server: { host: "127.0.0.1", port: Number(process.env.FOLIO_DEV_PORT || 5173), strictPort: true },
});
