#!/usr/bin/env node
/**
 * Bundle the worker-side coordinator extension into a standalone ESM file.
 *
 * The published package does not ship `src/` or `extensions/`, and a worker
 * container only mounts this one file, so every runtime import (typebox,
 * bash-paths) must be inlined into `dist/pi-coordinator.js`.
 */
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

await build({
  entryPoints: [resolve(root, "extensions", "pi-coordinator.ts")],
  outfile: resolve(root, "dist", "pi-coordinator.js"),
  bundle: true,
  packages: "bundle",
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "info",
});
