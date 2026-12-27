import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator } from "../dist/manager.js";
import { loadConfig } from "../dist/config.js";

const posix = { skip: process.platform === "win32" };
const sha = (char) => char.repeat(40);
const CONTROL_KEY = "k".repeat(43);

async function makeRepo(root) {
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.test"]);
  await writeFile(join(repo, "base"), "base");
  execFileSync("git", ["-C", repo, "add", "base"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "base"]);
  return repo;
}

/** A dead entry carrying every bulk field the slim pass is allowed to drop. */
function bulkEntry(id, repo, worktree, lastActivity) {
  return {
    id, name: `${id}-fixture`, status: "stopped", createdAt: 1, lastActivity,
    repo, worktree, branch: `pi/${id}`, cwd: repo, baseRef: sha("e"), pendingQuestions: [],
    outcome: "success_first", outcomeNote: "completed and integrated",
    lastText: "final report line ".repeat(200),
    cost: 0.42, tokens: { input: 10, output: 20, total: 30 },
    provider: "sub2api", model: "deepseek-v4.1-flash", thinking: "max",
    turns: 3, instructionsSent: 2, orchestratorChars: 500,
    spec: {
      goal: "", scope: ["src"], purpose: "implementation", task_type: "mechanical",
      requirements: [{ id: "R1", text: "must do the thing" }],
    },
    acceptance: { files: ["src/a.test.ts"], command: "true", hashes: {} },
    verification: {
      id: "v1", epoch: "e1", workerSha: sha("a"), targetSha: sha("b"), candidateTree: sha("c"), targetBranch: "main",
      command: "true", verifiedAt: 1, passed: true, codeChanged: true, changedFiles: ["src/a.ts"],
      existingValidationChanges: [], reviewContractHash: "d".repeat(64),
      result: { code: 0, stdout: "o".repeat(100), stderr: "", timedOut: false },
    },
    candidateReview: {
      verificationId: "v1", reviewedAt: 1,
      requirements: [{ id: "R1", met: true, evidence: "read the diff" }], test_changes: [],
    },
    integration: {
      workerSha: sha("a"), targetBranch: "main", previousTargetSha: sha("b"),
      mergedSha: sha("c"), candidateTree: sha("d"), integratedAt: 1,
    },
    workerProcess: { pid: 4242, platform: process.platform, started: "1" },
    heldLocks: [{ path: "/src/a.ts", mode: "rw", sessionId: id, ts: 1, repo: "repo" }],
  };
}

/** Coordinate a data dir seeded with two dead entries (old + fresh) and run gc. */
async function fixture(historySlimDays, fn) {
  const root = await mkdtemp(join(tmpdir(), "pi-history-slim-"));
  const repo = await makeRepo(root);
  const dataDir = join(root, "data");
  await mkdir(join(dataDir, "sessions"), { recursive: true });
  await mkdir(join(dataDir, "control-credentials"), { recursive: true, mode: 0o700 });
  const worktrees = join(root, "worktrees");
  const old = bulkEntry("s101", repo, join(worktrees, "s101"), 1);
  const fresh = bulkEntry("s102", repo, join(worktrees, "s102"), Date.now());
  for (const entry of [old, fresh]) {
    await writeFile(join(dataDir, "control-credentials", `${entry.id}.json`),
      JSON.stringify({ controlKey: CONTROL_KEY, scopeKey: `scope-${entry.id}` }), { mode: 0o600 });
  }
  await writeFile(join(dataDir, "state.json"), JSON.stringify({ counter: 2, history: [old, fresh] }));
  const coordinator = new Coordinator(loadConfig({ dataDir, workspaceRoot: worktrees, autoClean: false, historySlimDays }));
  try {
    await coordinator.init();
    const result = await coordinator.gc(["s101", "s102"]);
    await fn({ coordinator, result, old, fresh });
  } finally {
    await coordinator.stopAll().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

test("gc slims old dead entries to identity + cost evidence and keeps fresh ones intact", posix, async () => {
  await fixture(30, async ({ coordinator, result }) => {
    assert.equal(result.history_slimmed, 1, JSON.stringify(result));

    const old = coordinator.snapshot("s101");
    // The narrative and verification payloads are gone.
    for (const field of ["lastText", "context", "acceptance", "verification", "integration",
      "candidateReview", "workerProcess", "heldLocks"]) {
      assert.equal(old[field], undefined, `${field} should be slimmed`);
    }
    assert.equal(old.spec?.requirements, undefined, "spec requirements are slimmed");
    // Identity + cost evidence survives untouched.
    assert.equal(old.outcome, "success_first");
    assert.equal(old.cost, 0.42);
    assert.deepEqual(old.tokens, { input: 10, output: 20, total: 30 });
    assert.equal(old.provider, "sub2api");
    assert.equal(old.model, "deepseek-v4.1-flash");
    assert.equal(old.thinking, "max");
    assert.equal(old.turns, 3);
    assert.equal(old.instructionsSent, 2);
    assert.equal(old.orchestratorChars, 500);
    assert.equal(old.spec?.purpose, "implementation");
    assert.deepEqual(old.spec?.scope, ["src"]);
    assert.equal(old.branch, "pi/s101");
    assert.ok(old.reclaimed?.fields.includes("slimmed"), JSON.stringify(old.reclaimed));

    // The fresh entry keeps its full evidence (reclamation still trims its tails).
    const fresh = coordinator.snapshot("s102");
    assert.equal(fresh.verification?.id, "v1");
    assert.equal(fresh.candidateReview?.verificationId, "v1");
    assert.equal(fresh.integration?.mergedSha, sha("c"));
    assert.deepEqual(fresh.spec?.requirements, [{ id: "R1", text: "must do the thing" }]);
    assert.deepEqual(fresh.acceptance?.files, ["src/a.test.ts"]);
  });
});

test("historySlimDays=0 disables slimming while reclamation still compacts", posix, async () => {
  await fixture(0, async ({ coordinator, result }) => {
    assert.equal(result.history_slimmed, 0, JSON.stringify(result));
    const old = coordinator.snapshot("s101");
    assert.equal(old.verification?.id, "v1");
    assert.equal(old.candidateReview?.verificationId, "v1");
    assert.deepEqual(old.spec?.requirements, [{ id: "R1", text: "must do the thing" }]);
    assert.ok(old.lastText.length <= 500, "the ordinary reclaim still trims the tail");
    assert.ok(old.reclaimed?.fields.includes("lastText"), JSON.stringify(old.reclaimed));
  });
});
import { StateStore, validateSnapshot } from "../dist/state-store.js";

test("proof survives GC, restart and backup recovery without becoming a live permit", posix, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-history-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = await makeRepo(root);
  const config = loadConfig({ dataDir: join(root, "data"), workspaceRoot: join(root, "wt"), historySlimDays: 1, autoClean: false });
  const store = new StateStore(join(config.dataDir, "state.json"));
  await mkdir(config.dataDir);
  const worker = bulkEntry("s101", repo, join(root, "gone"), 1);
  worker.cost = 0;
  worker.integration.candidateTree = worker.verification.candidateTree;
  const ro = { ...worker, id:"s102", spec: { purpose:"review", scope:["src"] },
    verification: undefined, integration: undefined, candidateReview: undefined,
    reviewAcceptance: { acceptedAt:1, workerSha:sha("a"), note:"confirmed" } };
  const legacy = { ...ro, id:"s103", reviewAcceptance: undefined, reclaimed:{ fields:["slimmed"], credential:true, at:1 } };
  const failed = { ...worker, id:"s104", outcome:"abandoned", candidateReview:undefined, integration:undefined,
    verification:{ ...worker.verification, passed:false } };
  await writeFile(store.path, JSON.stringify({counter:104, history:[worker,ro,legacy,failed]}));
  const first = new Coordinator(config);
  await first.init();
  const price = {id:"invoice-A", amount:0, currency:"USD", source:"provider", reference:"credit note 1", session_ids:["s101"]};
  try {
    assert.equal((await first.report(["s101"])).tasks[0].cost_source, "unpriced");
    first.assertDependenciesSatisfied(["s101"]);
    await first.gc();
    assert.throws(() => first.assertDependenciesSatisfied(["s103"]), /historical proof unavailable/);
    await assert.rejects(first.priceWorker({...price, source:"estimate"}), /zero price/);
    await assert.rejects(first.priceWorker({...price, session_ids:["s101","s102"]}), /one session/);
    await assert.rejects(first.priceWorker({...price, currency:"GBP"}), /USD/);
    assert.equal((await first.priceWorker(price)).amount, 0);
    await assert.rejects(first.priceWorker({...price, amount:1}), /conflicts/);
    await assert.rejects(first.priceWorker({...price, id:"another"}), /final price/);
  } finally { await first.stopAll(); }
  const {state} = await store.load();
  const copy = structuredClone(state);
  copy.history.find(m=>m.id==="s101").historyProof.mergedSha = "x";
  assert.throws(() => validateSnapshot(copy, "bad"), /historyProof/);
  assert.throws(() => validateSnapshot({...state,history:[...state.history,state.history[0]]},"bad"), /duplicate/);
  await writeFile(store.backupPath, JSON.stringify(state));
  await writeFile(store.path, JSON.stringify(copy));
  assert.equal((await store.load()).recoveredFromBackup,true);
  const next = new Coordinator(config);
  await next.init();
  try {
    next.assertDependenciesSatisfied(["s101"]);
    assert.equal(next.snapshot("s101").verification, undefined);
    const report = await next.report();
    const tasks = Object.fromEntries(report.tasks.map(t=>[t.id,t]));
    assert.deepEqual(report.inconsistent_outcomes.map(x=>x.id), ["s103"]);
    assert.equal(tasks.s101.proof.status, "expired");
    assert.equal(tasks.s101.proof.mergedSha, sha("c"));
    assert.equal(tasks.s102.review_accepted,true);
    assert.equal(tasks.s103.proof.status, "unknown");
    assert.equal(tasks.s104.proof.status, "failed");
    assert.equal(tasks.s101.cost_source, "provider");
    assert.deepEqual(await next.priceWorker(price), {amount:0, source:"provider", reference:price.reference});
    await assert.rejects(next.priceWorker({...price, session_ids:["s102"]}), /conflicts/);
  } finally { await next.stopAll(); }
});
