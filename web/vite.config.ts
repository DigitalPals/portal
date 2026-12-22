import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import type { Plugin } from "vite";
import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

/** The server embeds dist/ and serves the .br file when the browser accepts it. */
function precompress(): Plugin {
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  let out = "dist";
  return {
    name: "portal-precompress",
    apply: "build",
    configResolved(config) { out = config.build.outDir; },
    closeBundle() {
      for (const file of walk(out)) {
        if (!/\.(js|css|html|svg|json|webmanifest)$/.test(file)) continue;
        const raw = readFileSync(file);
        const packed = brotliCompressSync(raw, {
          params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length },
        });
        if (packed.length < raw.length) writeFileSync(file + ".br", packed);
      }
    },
  };
}

// `npm run dev` proxies to a real server (PORTAL_SERVER=http://portal.localhost:8080)
// or, by default, to the mock server started with `npm run mock`.
const server = process.env.PORTAL_SERVER ?? "http://127.0.0.1:8787";
const proxy = {
  target: server,
  ws: true,
  changeOrigin: true,
  // The server accepts cookie requests from its own origin only.
  headers: { origin: new URL(server).origin },
};

export default defineConfig({
  plugins: [solid(), precompress()],
  server: {
    port: Number(process.env.PORT ?? 5173),
    strictPort: true,
    host: "127.0.0.1",
    allowedHosts: [".localhost"],
    fs: { allow: [".."] },
    proxy: { "/api": proxy, "/pair": proxy, "/oauth": proxy, "/webauthn": proxy, "/setup": proxy },
  },
  build: {
    target: ["chrome120", "firefox121", "safari17.4"],
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    reportCompressedSize: false,
  },
  worker: { format: "es" },
  test: { environment: "node", include: ["test/**/*.test.ts"] },
});
