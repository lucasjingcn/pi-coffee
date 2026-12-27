/**
 * The worker coordinator extension is shipped as one self-contained ESM bundle.
 * A published package has no `src/`, and a worker container mounts only this
 * file, so it must load with neither sources nor `node_modules` beside it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = join(root, "dist", "pi-coordinator.js");

const EXPECTED_TOOLS = [
  "coord_send",
  "coord_inbox",
  "coord_claim",
  "coord_release",
  "coord_board_post",
  "coord_board_read",
  "coord_ask",
  "coord_status",
];

test("the standalone bundle loads without src or node_modules and registers its tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-coordinator-bundle-"));
  const saved = Object.fromEntries(
    ["PI_COORD_URL", "PI_COORD_SESSION_ID", "PI_COORD_TOKEN"].map((key) => [key, process.env[key]]),
  );
  try {
    // Emulate an installed copy: the bundle carries its own dependencies.
    const isolated = join(dir, "pi-coordinator.js");
    cpSync(bundle, isolated);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    assert.ok(!existsSync(join(dir, "src")), "fixture has no source tree");
    assert.ok(!existsSync(join(dir, "node_modules")), "fixture has no node_modules");
    assert.doesNotMatch(readFileSync(isolated, "utf8"), /from\s+["']typebox["']|\.\.\/src\/bash-paths/);

    process.env.PI_COORD_URL = "http://127.0.0.1:1";
    process.env.PI_COORD_SESSION_ID = "bundle-test";
    delete process.env.PI_COORD_TOKEN;

    const mod = await import(pathToFileURL(isolated).href);
    assert.equal(typeof mod.default, "function");

    const tools = new Map();
    const events = [];
    mod.default({
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
      on(name, handler) {
        events.push({ name, handler });
      },
      sendUserMessage() {},
    });

    assert.deepEqual([...tools.keys()], EXPECTED_TOOLS);
    for (const tool of tools.values()) {
      assert.equal(tool.parameters?.type, "object", `${tool.name} keeps its typebox schema`);
    }
    for (const event of ["tool_call", "session_start", "session_shutdown"]) {
      assert.ok(events.some((entry) => entry.name === event), `registers the ${event} hook`);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config defaults to the bundled extension while keeping overrides", async () => {
  const { loadConfig } = await import("../dist/config.js");
  const saved = Object.fromEntries(["PI_COFFEE_EXTENSION"].map((key) => [key, process.env[key]]));
  delete process.env.PI_COFFEE_EXTENSION;
  try {
    assert.equal(loadConfig({ dataDir: join(tmpdir(), "pi-config-test") }).extensionPath, bundle);
    process.env.PI_COFFEE_EXTENSION = "/custom/extension.js";
    assert.equal(loadConfig().extensionPath, "/custom/extension.js");
    assert.equal(loadConfig({ extensionPath: "/override/extension.ts" }).extensionPath, "/override/extension.ts");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("doctor checks the default and the user-specified extension", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-doctor-extension-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "test" } }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("PI_COFFEE_")) delete env[key];
  delete env.PI_CODING_AGENT_DIR;
  delete env.DSH_HOME;
  delete env.CODEX_HOME;
  delete env.DEEPSEEK_API_KEY;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    PI_COFFEE_ENV_FILE: join(dir, "env"),
    PI_COFFEE_DATA_DIR: join(dir, "data"),
  });
  const run = (extra) => spawnSync(process.execPath, [join(root, "scripts", "doctor.mjs")], {
    cwd: root, env: { ...env, ...extra }, encoding: "utf8",
  });
  try {
    const defaults = run({});
    assert.equal(defaults.status, 0, defaults.stdout + defaults.stderr);
    assert.match(defaults.stdout, /ok\s+coordinator extension\s+.*dist\/pi-coordinator\.js \(default\)/);

    const custom = join(dir, "custom-extension.mjs");
    writeFileSync(custom, "export default function () {}\n");
    const accepted = run({ PI_COFFEE_EXTENSION: custom });
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.match(accepted.stdout, /ok\s+coordinator extension\s+.*custom-extension\.mjs \(from PI_COFFEE_EXTENSION\)/);

    const missing = run({ PI_COFFEE_EXTENSION: join(dir, "missing-extension.js") });
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /FAIL\s+coordinator extension/);
    assert.match(missing.stdout, /PI_COFFEE_EXTENSION points to a missing file/);
    assert.match(missing.stdout, /dist\/pi-coordinator\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
