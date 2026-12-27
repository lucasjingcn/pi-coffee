#!/usr/bin/env node
/**
 * End-to-end smoke test for pi-coffee.
 *
 * Boots the daemon against a throwaway git repo and exercises the full control surface:
 * spec linter, task-type gate, scope overlap, acceptance test-first + lock, committed-diff,
 * two-strikes gate, model routing, finish/report, and scoreboard persistence.
 *
 * In the default live mode the daemon drives real `pi` workers (a couple of tiny prompts).
 * With SMOKE_LIVE=0 the smoke is fully deterministic and credential-free: it installs a
 * disposable fake `pi` that speaks just enough JSONL RPC (state/stats/prompt/model) and never
 * touches installed pi or any model provider. Model routing and the two-strikes
 * gate are exercised in both modes (against the fake offline, real models live).
 *
 * The daemon is always started with an isolated environment (own host/port/data dir/worktree
 * root/no token) so inherited PI_COFFEE_* settings cannot leak into the test.
 *
 * Usage: node scripts/smoke.mjs           (or: npm run smoke / ./smoke.sh)
 */
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sleep } from "./lib/cli.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = process.env.SMOKE_PORT || String(8890 + Math.floor(Math.random() * 100));
const BASE = `http://127.0.0.1:${PORT}`;
const LIVE = process.env.SMOKE_LIVE !== "0";
const WORK = mkdtempSync(join(tmpdir(), "pi-coffee-smoke-"));
const REPO = join(WORK, "repo");
const DATA = join(WORK, "data");
const WORKTREES = join(DATA, "worktrees");

let failures = 0;
let daemon = null;
let daemonExitErr = null;
let daemonStderr = "";

function check(name, cond, detail) {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail !== undefined ? `  -> ${JSON.stringify(detail)}` : ""}`);
  }
}

function git(args) {
  execFileSync("git", args, { cwd: REPO, stdio: "ignore" });
}

async function mcpCall(name, args) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await res.json();
  const r = j.result || {};
  const text = r.content?.[0]?.text ?? "";
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { isError: !!r.isError, data };
}

/**
 * A disposable fake `pi --mode rpc` used by SMOKE_LIVE=0. It implements the small JSONL RPC
 * surface the daemon needs (get_state, get_session_stats, prompt/set_model/...), so the offline
 * smoke needs no installed `pi` and no model credentials.
 */
const FAKE_PI_SOURCE = String.raw`#!/usr/bin/env node
// Disposable fake pi for the offline pi-coffee smoke test. Speaks minimal JSONL RPC.
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
function argValue(flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}
let provider = argValue("--provider") ?? "fake";
let model = argValue("--model") ?? "fake-model";
let name = argValue("--name") ?? "fake";
const sessionId = "fake-session";

let streaming = false;
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function respond(cmd, data) {
  send({ id: cmd.id, type: "response", command: cmd.type, success: true, data: data ?? {} });
}
function event(type, extra) {
  send({ type, ...(extra ?? {}) });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd;
  try {
    cmd = JSON.parse(trimmed);
  } catch {
    return;
  }
  switch (cmd.type) {
    case "get_state":
      return respond(cmd, {
        isStreaming: streaming,
        sessionId,
        sessionName: name,
        model: { provider, id: model, name: model },
        messageCount: 0,
        pendingMessageCount: 0,
      });
    case "get_session_stats":
      return respond(cmd, {
        sessionId,
        userMessages: 1,
        assistantMessages: 1,
        toolCalls: 0,
        totalMessages: 2,
        tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
        cost: 0,
        contextUsage: { tokens: 15, contextWindow: 100000, percent: 0.015 },
      });
    case "get_last_assistant_text":
      return respond(cmd, { text: null });
    case "get_entries":
      return respond(cmd, { entries: [], leafId: null });
    case "set_session_name":
      if (typeof cmd.name === "string") name = cmd.name;
      return respond(cmd, {});
    case "set_model":
      if (typeof cmd.provider === "string") provider = cmd.provider;
      if (typeof cmd.modelId === "string") model = cmd.modelId;
      return respond(cmd, {});
    case "clear_queue":
      return respond(cmd, { steering: [], followUp: [] });
    case "prompt":
    case "steer":
    case "follow_up": {
      respond(cmd, {});
      streaming = true;
      event("agent_start");
      setImmediate(() => {
        streaming = false;
        event("agent_settled");
      });
      return;
    }
    default:
      // set_session_name, set_model, abort, new_session, compact, bash, ...
      return respond(cmd, {});
  }
});
rl.on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
`;

function createFakePi() {
  const path = join(WORK, "fake-pi.mjs");
  writeFileSync(path, FAKE_PI_SOURCE, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function startDaemon(piBin) {
  // Isolate every inherited PI_COFFEE_* setting so nothing can redirect the daemon, break the health
  // check, or sabotage the smoke (e.g. PI_COFFEE_MAX_SESSIONS=0, PI_COFFEE_BASE_REF=bad, a token, a
  // remote host, or a shared worktree root). Start from a clean slate, then pin our own config.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("PI_COFFEE_")) delete env[key];
  Object.assign(env, {
    PI_COFFEE_HOST: "127.0.0.1",
    PI_COFFEE_PORT: PORT,
    PI_COFFEE_DEFAULT_REPO: REPO,
    PI_COFFEE_DATA_DIR: DATA,
    PI_COFFEE_WORKSPACE_ROOT: WORKTREES,
    PI_COFFEE_AUTO_CLEAN: "1",
    PI_COFFEE_PI_BIN: piBin,
  });
  if (LIVE) {
    // Live smoke may keep the operator's chosen worker model/provider/bin from the original env.
    for (const key of ["PI_COFFEE_PI_BIN", "PI_COFFEE_PROVIDER", "PI_COFFEE_MODEL", "PI_COFFEE_STRONG_MODEL"]) {
      const v = process.env[key];
      if (v && v.length > 0) env[key] = v;
    }
    if (!env.PI_COFFEE_PI_BIN) env.PI_COFFEE_PI_BIN = "pi";
  }
  daemonExitErr = null;
  daemonStderr = "";
  daemon = spawn(process.execPath, ["dist/index.js"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  daemon.stderr.on("data", (d) => {
    daemonStderr += d.toString("utf8");
    if (process.env.SMOKE_VERBOSE) process.stderr.write(d);
  });
  daemon.on("exit", (code, signal) => {
    if (!daemonExitErr) {
      daemonExitErr = new Error(
        `daemon exited before ready (code=${code ?? "null"} signal=${signal ?? "null"})` +
          (daemonStderr ? `: ${daemonStderr.slice(-1200)}` : ""),
      );
    }
  });
  daemon.on("error", (err) => {
    if (!daemonExitErr) daemonExitErr = err;
  });
}

async function waitHealth(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (daemonExitErr) throw daemonExitErr;
    try {
      const r = await fetch(`${BASE}/internal/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error(`daemon did not become healthy${daemonExitErr ? `: ${daemonExitErr.message}` : ""}`);
}

async function stopDaemon() {
  const proc = daemon;
  if (!proc) return;
  daemon = null;
  const exited = new Promise((res) => proc.once("exit", res));
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill("SIGTERM");
    await Promise.race([exited, sleep(6000)]);
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill("SIGKILL");
    await Promise.race([exited, sleep(2000)]);
  }
}

async function main() {
  console.log(`pi-coffee smoke test (port ${PORT}, live=${LIVE})`);
  const piBin = LIVE ? process.env.PI_COFFEE_PI_BIN || "pi" : createFakePi();
  mkdirSync(REPO, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: REPO, stdio: "ignore" });
  git(["config", "user.email", "smoke@test"]);
  git(["config", "user.name", "smoke"]);
  execFileSync("bash", ["-c", "mkdir -p src && echo base > base.txt"], { cwd: REPO, stdio: "ignore" });
  git(["add", "-A"]);
  git(["commit", "-qm", "init"]);

  startDaemon(piBin);
  await waitHealth();

  // --- spec linter -------------------------------------------------------------------------
  let r = await mcpCall("pi_spawn", {});
  check("A  no spec/prompt is rejected", r.data?.error === "provide a task spec or a prompt", r.data);

  r = await mcpCall("pi_spawn", { spec: { goal: "", scope: [] } });
  check(
    "B  incomplete spec lists missing fields",
    Array.isArray(r.data?.missing) && r.data.missing.includes("goal") && r.data.missing.includes("scope"),
    r.data,
  );

  r = await mcpCall("pi_spawn", { spec: { goal: "g", scope: ["src/a.ts"], task_type: "design" } });
  check("C  task-type gate blocks design", r.isError && r.data?.rule === "no-delegate-judgment", r.data);

  // --- spec + acceptance test-first --------------------------------------------------------
  r = await mcpCall("pi_spawn", {
    task: "A",
    spec: { goal: "make the acceptance test pass", scope: ["src/a.ts", "y.txt"], task_type: "mechanical", purpose: "implementation" },
    acceptance_files: [{ path: "tests/acc.txt", content: "PASS" }],
    acceptance_command: "cat tests/acc.txt",
  });
  const s1 = r.data;
  check("D1 structured spec spawn succeeds", !!s1?.id && !!s1?.control_key && !!s1?.scope_key && s1?.spec?.goal === "make the acceptance test pass", s1?.id);
  check("D1a implementation purpose survives MCP dispatch", s1?.purpose === "implementation" && s1?.spec?.purpose === "implementation", s1?.purpose);
  check("D2 acceptance file written into worktree", s1?.id && existsSync(join(WORKTREES, s1.id, "tests/acc.txt")));

  r = await mcpCall("pi_claim", { session_id: s1.id, control_key: s1.control_key, paths: ["tests/acc.txt"], mode: "rw" });
  check("D3 acceptance test is locked against the worker", r.data?.ok === false && r.data?.conflicts?.[0]?.sessionId === "codex", r.data);

  // --- scope overlap -----------------------------------------------------------------------
  r = await mcpCall("pi_spawn", { task: "B", spec: { goal: "overlap", scope: ["src/a.ts"], task_type: "mechanical" } });
  check("E  overlapping scope rejected at dispatch", r.isError, r.data);

  r = await mcpCall("pi_spawn", { task: "C", scope_key: s1.scope_key, spec: { goal: "Reply with exactly READY and stop; do not modify any files.", scope: ["src/other.ts"], task_type: "feature", purpose: "review" } });
  const s3 = r.data;
  check("F  non-overlapping spawn succeeds", !!s3?.id && s3?.scope_key === s1.scope_key, s3?.id);
  check("F2 the spec became the first instruction (attempt 1)", s3?.instructions_sent === 1, s3?.instructions_sent);

  // --- committed diff visibility -----------------------------------------------------------
  await mcpCall("pi_exec", { session_id: s1.id, control_key: s1.control_key, command: "printf y > y.txt && git add -A && git commit -qm y" });
  r = await mcpCall("pi_diff", { session_id: s1.id });
  check("G  pi_diff shows committed changes", (r.data?.files || []).includes("y.txt"), r.data?.files);

  // --- finish + report ---------------------------------------------------------------------
  r = await mcpCall("pi_finish", { session_id: s1.id, control_key: s1.control_key, outcome: "success_first" });
  check("H0 unverified success is rejected", r.isError, r.data);
  r = await mcpCall("pi_verify", { session_id: s1.id, control_key: s1.control_key });
  check("H1 exact integration candidate passes verification", r.data?.passed === true, r.data);
  r = await mcpCall("pi_merge", { session_id: s1.id, control_key: s1.control_key });
  check("H2 verified candidate integrates", r.data?.ok === true, r.data);
  await mcpCall("pi_finish", { session_id: s1.id, control_key: s1.control_key, outcome: "success_first", tests_owned_by_codex: true });
  r = await mcpCall("pi_report", {});
  check("H  report counts the closed workstream", (r.data?.counts?.success_first || 0) >= 1, r.data?.counts);
  check("H5 report separates implementation and review", r.data?.workstreams_by_purpose?.implementation?.total === 1
    && r.data?.workstreams_by_purpose?.review?.total === 1
    && r.data?.tasks?.find((task) => task.id === s3.id)?.purpose === "review", r.data);
  r = await mcpCall("pi_record_cost", { id: "smoke-orchestrator", amount: 0.25, currency: "USD", source: "manual", reference: "offline test fixture, not a provider charge", session_ids: [s1.id], control_keys: {[s1.id]:s1.control_key} });
  check("H3 sourced cost registration", !r.isError && r.data?.id === "smoke-orchestrator", r.data);
  r = await mcpCall("pi_metrics", { session_ids: [s1.id] });
  if (!LIVE) {
    check("H4a token use without a price stays incomplete", r.data?.combined?.complete === false
      && r.data?.worker?.sources?.unpriced === 1 && r.data?.combined?.total === null, r.data);
    r = await mcpCall("pi_record_cost", { kind: "worker", id: "smoke-no-charge", amount: 0, currency: "USD",
      source: "manual", reference: "offline fake worker", session_ids: [s1.id], control_keys: {[s1.id]:s1.control_key} });
    check("H4b sourced offline zero price", !r.isError && r.data?.amount === 0, r.data);
    r = await mcpCall("pi_metrics", { session_ids: [s1.id] });
  }
  check("H4 cost evidence reports source and coverage", r.data?.orchestrator?.sources?.includes("manual")
    && (LIVE ? r.data?.combined?.complete === r.data?.worker?.complete
      : r.data?.combined?.complete === true && r.data?.combined?.total === 0.25), r.data);

  // --- model routing + two-strikes (fake pi offline, real models live) --------------------
  await mcpCall("pi_wait", { session_ids: [s3.id], until: "settled", timeout_ms: 60000 });
  r = await mcpCall("pi_send", { session_id: s3.id, control_key: s3.control_key, message: "Reply with exactly OK and stop." });
  check(
    "L1  retry (attempt 2) does NOT auto-escalate the model",
    !r.data?.escalated_to && r.data?.instructions_sent === 2,
    r.data,
  );
  r = await mcpCall("pi_send", { session_id: s3.id, control_key: s3.control_key, message: "third instruction" });
  check("L2  third instruction blocked (two-strikes)", r.isError && r.data?.rule === "two-strikes", r.data);

  // --- persistence across restart ----------------------------------------------------------
  await mcpCall("pi_stop", { session_id: s1.id, control_key: s1.control_key });
  check("J  finished worker's worktree auto-cleaned", !existsSync(join(WORKTREES, s1.id)), join(WORKTREES, s1.id));
  await stopDaemon();
  startDaemon(piBin);
  await waitHealth();
  r = await mcpCall("pi_report", {});
  check(
    "I  scoreboard survives a daemon restart",
    (r.data?.counts?.success_first || 0) >= 1 && (r.data?.archived_tasks || 0) >= 1,
    r.data?.counts,
  );
}

main()
  .catch((e) => {
    failures++;
    console.error("smoke test error:", e);
  })
  .finally(async () => {
    await stopDaemon().catch(() => {});
    rmSync(WORK, { recursive: true, force: true });
    console.log(failures === 0 ? "\nSMOKE OK" : `\nSMOKE FAILED (${failures})`);
    process.exit(failures === 0 ? 0 : 1);
  });
