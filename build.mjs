// SPDX-License-Identifier: AGPL-3.0-only
// Bundles the pine-runner service into dist/server.mjs (HTTP + worker pool) and
// dist/worker.mjs (one PineTS job at a time, inside a worker thread).
// pinets (AGPL-3.0) is a dependency of this package only; nothing else in the
// repo imports it.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const pinetsPackage = JSON.parse(
  await readFile(path.join(root, "node_modules/pinets/package.json"), "utf8")
);

await build({
  absWorkingDir: root,
  entryPoints: { server: "src/server.ts", worker: "src/worker.ts" },
  outdir: path.join(root, "dist"),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  define: { __PINETS_VERSION__: JSON.stringify(pinetsPackage.version) },
  // Some bundled CommonJS dependencies call require() for Node builtins.
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  sourcemap: "linked",
  legalComments: "none",
  logLevel: "warning",
});

console.log(
  `pine-runner bundle: dist/server.mjs, dist/worker.mjs (pinets ${pinetsPackage.version})`
);
