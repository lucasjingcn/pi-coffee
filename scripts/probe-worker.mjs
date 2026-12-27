#!/usr/bin/env node
// No prompts or credentials. Run from the checkout, unpacked package, or image.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { PiRpcClient } from "../dist/rpc-client.js";
import { loadConfig } from "../dist/config.js";

const { extensionPath, skillsDir } = loadConfig();
const piBin = process.argv[2] || "pi";
const root = await mkdtemp(join(tmpdir(), "coffee-probe-"));
const cwd = join(root, "repo");
const calls = [];
let conflict = false;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const path = req.url.split("?")[0];
  const data = body ? JSON.parse(body) : {};
  calls.push({ path, data });
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(path === "/internal/claim" && conflict
    ? { ok: false, conflicts: [{ sessionId: "peer", path: "item" }] }
    : { ok: true, messages: [] }));
});
await new Promise((done, reject) => server.on("error", reject).listen(0, "127.0.0.1", done));
const coord = { PI_COORD_URL: "http://127.0.0.1:" + server.address().port, PI_COORD_SESSION_ID: "s1", PI_COORD_TOKEN: "fixture" };
const rpc = new PiRpcClient({
  piBin, cwd, sessionDir: join(root, "sessions"), extensionPath, skillDir: skillsDir,
  env: { ...coord, HOME: root, PI_CODING_AGENT_DIR: join(root, "agent"), PI_SKIP_VERSION_CHECK: "1" },
});
try {
  await mkdir(cwd);
  // PiRpcClient inherits the parent environment. Do not forward provider keys.
  for (const name of Object.keys(process.env)) {
    if (!["PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot", "LANG"].includes(name)) delete process.env[name];
  }
  await rpc.start(25000);
  for (let n = 0; n < 100 && !calls.some(c => c.path === "/internal/hello"); n++) await sleep(50);
  assert(calls.some(c => c.path === "/internal/hello" && c.data.sessionId === "s1"), "missing worker hello");
  await rpc.stop();
  // Exercise the exact packaged handler without a model turn.
  Object.assign(process.env, coord);
  const hooks = new Map();
  const extension = await import(pathToFileURL(resolve(extensionPath)).href);
  extension.default({ on: (name, fn) => hooks.set(name, fn), registerTool() {} });
  const write = () => hooks.get("tool_call")({ toolName: "bash", input: { command: "echo ok > item" } }, { cwd });
  assert.equal(await write(), undefined);
  assert.deepEqual(calls.find(c => c.path === "/internal/claim")?.data.paths, ["item"]);
  conflict = true;
  const denied = await write();
  assert.equal(denied.block, true);
  assert.match(denied.reason, /peer/);
  const last = calls.length;
  await hooks.get("session_shutdown")();
  assert(calls.slice(last).some(c => c.path === "/internal/release" && c.data.sessionId === "s1"));
  console.log("Worker probe passed: real Pi RPC + hello, bundled write hook + conflict + release");
} finally {
  await rpc.stop();
  server.close();
  await rm(root, { recursive: true, force: true });
}
