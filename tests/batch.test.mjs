import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator } from "../dist/manager.js";
import { loadConfig } from "../dist/config.js";
import { PiRpcClient } from "../dist/rpc-client.js";
import { validateSnapshot } from "../dist/state-store.js";
import { validateReviewSpec } from "../dist/candidate-review.js";
import { demandReport } from "../dist/demand.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/mcp-server.js";

const hash = (key) => createHash("sha256").update(key).digest("hex");
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const approved = (requirements, changes = []) => ({
  requirements: requirements.map((r) => ({
    id: r.id,
    met: true,
    evidence: "read joint diff and checked expected values",
  })),
  test_changes: changes.map((path) => ({ path, approved: true, reason: "asserts the declared unit" })),
});
const joint = 'test "$(cat api)" = "$(cat ui)" && test -f tests/unit.test.js';
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-joint-"));
  const repo = join(root, "repo");
  await mkdir(join(repo, "tests"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "user.email", "test@example.test");
  await writeFile(join(repo, "tests/unit.test.js"), "old");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const config = loadConfig({
    dataDir: join(root, "data"),
    workspaceRoot: join(root, "workers"),
    defaultRepo: repo,
    autoClean: false,
    historySlimDays: 1,
  });
  const c = new Coordinator(config);
  await c.init();
  let stopped = false;
  const stop = async () => {
    if (!stopped) {
      await c.stopAll();
      stopped = true;
    }
  };
  t.after(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });
  for (const method of ["start", "stop", "getState"])
    t.mock.method(PiRpcClient.prototype, method, async () => ({ isStreaming: false }));
  t.mock.method(PiRpcClient.prototype, "prompt", async function () {
    this.emit("event", { type: "agent_settled" });
    return { success: true };
  });
  const workers = [],
    control_keys = {};
  for (const [i, path] of ["api", "ui", "tests/unit.test.js"].entries()) {
    const secret = "test-capability-" + i;
    const scope = i === 0 && options.extra ? [path, "extra"] : [path];
    const requirements = [{ id: "unit", text: "agree on measurement" }];
    const meta = await c.spawn({
      repo,
      controlKeyHash: hash(secret),
      scopeKeyHash: hash("same"),
      acceptanceCommand: i === 1 ? undefined : "test -s " + path,
      spec: {
        goal: "produce " + path,
        scope,
        requirements,
        validation_paths: ["tests"],
        purpose: "implementation",
        demand_id: "coffee-12",
        work_item: "item-" + i,
        ...(i === 1
          ? { validators: [{ id: "ui", command: 'test -s ui && test "$UNIT" = seconds', env: { UNIT: "seconds" } }] }
          : {}),
      },
    });
    control_keys[meta.id] = secret;
    workers.push(meta);
    for (const p of scope) await writeFile(join(meta.worktree, p), i === 1 && options.mismatch ? "ms" : "s");
    git(meta.worktree, "add", ".");
    git(meta.worktree, "commit", "-qm", "member " + i);
    const proof = await c.verify(meta.id);
    assert.ok(proof.passed, proof.failure);
    await c.review(meta.id, proof.id, approved(requirements, proof.existingValidationChanges));
  }
  const members = workers.map((w) => ({ session_id: w.id, adoption: "full", reason: "checked member diff" }));
  const input = {
    action: "handoff",
    members,
    control_keys,
    requirements: [{ id: "cross", text: "API and UI must agree" }],
    acceptance_command: joint,
  };
  let batch_id, verification_id;
  const call = async (action, overrides = {}) => {
    const result = await c.batch({ action, batch_id, control_keys, verification_id, ...overrides });
    batch_id = result.id;
    verification_id = result.verification?.id;
    return result;
  };
  const freeze = async (params = {}) => call("handoff", { ...input, ...params });
  const review = async (v) => call("review", { review: approved(v.requirements, v.existingValidationChanges) });
  return { c, workers, repo, config, root, input, call, freeze, review, members, control_keys, stop };
}

test("three verified workers land one joint delivery and retain one receipt through GC, restart and replay", async (t) => {
  const { c, workers, repo, config, call, freeze, review, control_keys, stop } = await fixture(t);
  const b = await freeze();
  const ids = workers.map((w) => w.id);
  await assert.rejects(call("status", { control_keys: {} }), /control_key/);
  await assert.rejects(c.merge(ids[0]), /pending batch/);
  await assert.rejects(c.setOutcome(ids[0], "handed_off"), /receipt/);
  const { verification: v } = await call("verify");
  assert.ok(v.passed, v.failure);
  assert.deepEqual(v.existingValidationChanges, ["tests/unit.test.js"]);
  const proof = await c.evidenceGet(ids[0], v.id);
  assert.equal(proof.manifest.validators.length, 4);
  await assert.rejects(call("merge"), /review/);
  await assert.rejects(call("review", { review: approved(v.requirements) }), /validation change/);
  await assert.rejects(
    call("review", { verification_id: b.id, review: approved(v.requirements) }),
    /verification_id/,
  );
  await review(v);
  const { receipt } = await call("merge");
  assert.equal(receipt.tree, git(repo, "rev-parse", "HEAD^{tree}"));
  assert.equal(receipt.mergedSha, v.commit);
  assert.deepEqual((await call("merge")).receipt, receipt);
  assert.equal(git(repo, "for-each-ref", "refs/pi-coffee/batches"), "");
  assert.equal(c.locks.list().length, 0);
  for (const id of ids) {
    assert.equal(c.snapshot(id).status, "stopped");
    assert.equal(c.snapshot(id).integration, undefined);
    assert.equal(c.snapshot(id).outcome, "handed_off");
    c.get(id).meta.lastActivity = 1;
    c.history.find((s) => s.id === id).lastActivity = 1;
  }
  assert.equal((await c.report([ids[0]])).delivered_demands, 0);
  assert.equal((await c.gc(ids)).history_slimmed, 3);
  await stop();
  const state = JSON.parse(await readFile(join(config.dataDir, "state.json"), "utf8"));
  const corrupt = structuredClone(state);
  corrupt.batches[0].receipt.tree = "0".repeat(40);
  assert.throws(() => validateSnapshot(corrupt, "bad"), /batches/);
  assert.throws(
    () => validateSnapshot({ ...state, batches: [...state.batches, ...state.batches] }, "bad"),
    /batches/,
  );
  const next = new Coordinator(config);
  await next.init();
  try {
    const replay = await next.batch({ action: "merge", batch_id: b.id, verification_id: v.id, control_keys });
    assert.deepEqual(replay.receipt, receipt);
    const report = await next.report(ids);
    assert.equal(report.delivered_demands, 1);
    assert.equal(report.demands[0].contributions, 3);
    assert.equal(report.counts.handed_off, 3);
    assert.equal(report.counts.success_first, 0);
    next.assertDependenciesSatisfied(ids);
  } finally {
    await next.stopAll();
  }
});

test("incompatible units pass independent checks but fail combined verification", async (t) => {
  const { c, repo, call, freeze } = await fixture(t, { mismatch: true });
  const before = git(repo, "rev-parse", "HEAD");
  await freeze();
  const b = await call("verify");
  assert.equal(b.verification.passed, false);
  assert.match(b.verification.failure, /joint/);
  await assert.rejects(call("merge"), /successful/);
  assert.equal(git(repo, "rev-parse", "HEAD"), before);
  assert.equal((await c.report()).delivered_demands, 0);
  assert.equal(git(repo, "branch", "--list", "pi-batch/*"), "");
  await call("cancel");
});

test("partial path selection, omitted work, pending status, external squash and required checks", async (t) => {
  const { c, repo, workers, call, members, freeze, review } = await fixture(t, { extra: true });
  members[0].adoption = "partial";
  members[0].paths = ["unrelated"];
  await assert.rejects(freeze(), /subset/);
  members[0].paths = ["api"];
  members[2].adoption = "pending";
  await freeze();
  await assert.rejects(call("verify"), /pending/);
  await call("cancel");
  members[2].adoption = "not_adopted";
  const b = await freeze({ batch_id: undefined });
  const { verification: v } = await call("verify");
  assert.ok(v.passed, v.failure);
  await review(v);
  await assert.rejects(call("confirm", { merged_sha: "a".repeat(40) }), /git|tree/i);
  assert.equal((await c.report()).demands[0].status, "pending_verification");
  await assert.rejects(call("confirm", { merged_sha: b.targetSha }), /differs/);
  git(repo, "merge", "--squash", v.commit);
  git(repo, "commit", "-qm", "squash");
  const merged_sha = git(repo, "rev-parse", "HEAD");
  assert.equal(git(repo, "show", "HEAD:tests/unit.test.js"), "old");
  assert.equal(git(repo, "ls-files", "extra"), "");
  git(repo, "commit", "--allow-empty", "-qm", "later");
  c.gh.repoUrl = async () => "https://example.test/o/r";
  c.gh.viewPr = async () => ({
    url: "https://example.test/o/r/pull/7",
    number: 7,
    state: "MERGED",
    mergeCommit: merged_sha,
    headRefOid: v.commit,
    isCrossRepository: false,
    baseRefName: "main",
  });
  c.gh.checkRequired = async () => {
    throw Error("checks pending");
  };
  await assert.rejects(call("confirm", { merged_sha, pr_number: 7 }), /checks pending/);
  assert.equal((await c.report()).delivered_demands, 0);
  await assert.rejects(call("confirm", { merged_sha }), /observed PR/);
  c.gh.checkRequired = async () => ["ci"];
  const { receipt } = await call("confirm", { merged_sha, pr_number: 7 });
  assert.deepEqual(receipt.checks, ["ci"]);
  assert.deepEqual((await call("confirm", { merged_sha, pr_number: 7 })).receipt, receipt);
  await assert.rejects(call("confirm", { merged_sha: b.targetSha }), /conflicting/);
  assert.equal((await c.report()).demands[0].contributions, 2);
  assert.throws(() => c.assertDependenciesSatisfied([workers[0].id]), /not fully adopted/);
  c.assertDependenciesSatisfied([workers[1].id]);
  assert.throws(() => c.assertDependenciesSatisfied([workers[2].id]), /not fully adopted/);
  await c.gc();
  assert.equal(await readFile(join(workers[0].worktree, "extra"), "utf8"), "s");
});

test("MCP enforces control for every member, shared scope and frozen contract", async (t) => {
  const { c, input, workers, repo, control_keys } = await fixture(t);
  const server = buildServer(c);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const rpc = (args) => client.callTool({ name: "pi_batch", arguments: args });
  const id = workers[2].id;
  const last = c.get(id).meta;
  assert.ok((await rpc({ ...input, control_keys: { ...control_keys, [id]: "wrong" } })).isError);
  last.scopeKeyHash = hash("foreign");
  await assert.rejects(c.batch(input), /scope/);
  last.scopeKeyHash = hash("same");
  const result = await rpc(input);
  assert.ok(!result.isError, result.content[0].text);
  const batch_id = JSON.parse(result.content[0].text).id;
  const verify = () => c.batch({ action: "verify", batch_id, control_keys });
  last.spec.goal += "changed";
  await assert.rejects(verify(), /contract/);
  last.spec.goal = "produce tests/unit.test.js";
  await writeFile(join(last.worktree, "dirty"), "extra");
  await assert.rejects(verify(), /changed/);
  await rm(join(last.worktree, "dirty"));
  git(repo, "commit", "--allow-empty", "-qm", "advance");
  await assert.rejects(verify(), /target changed/);
  git(last.worktree, "commit", "--allow-empty", "-qm", "move worker");
  await assert.rejects(verify(), /target changed|worker changed/);
  assert.equal((await c.report()).delivered_demands, 0);
});

test("group attempts and prices within the demand, repository and scope only", () => {
  assert.throws(() => validateReviewSpec({ demand_id: "task" }), /together/);
  assert.throws(() => validateReviewSpec({ demand_id: "../task", work_item: "left" }), /identifiers/);
  const entry = {
    demandRepo: "one",
    repo: "dir",
    scopeKeyHash: "hidden",
    spec: { demand_id: "task", work_item: "api" },
    createdAt: 1,
  };
  const sessions = [
    { ...entry, id: "s1", cost: 2, outcome: "abandoned" },
    { ...entry, id: "s2", cost: 1, outcome: "taken_over" },
    { ...entry, id: "s3", cost: 0, tokens: { input: 12 } },
    { ...entry, id: "s4", cost: 7, demandRepo: "other" },
    { ...entry, id: "s5", cost: 9, scopeKeyHash: "another" },
  ];
  const data = demandReport(
    sessions,
    sessions,
    [],
    [{ id: "bill", session_ids: ["s1", "s5"], amount: 3, currency: "USD", source: "provider", reference: "1" }],
  );
  assert.equal(data.demands.length, 3);
  const first = data.demands[0];
  assert.equal(first.attempts, 3);
  assert.equal(first.work_items[0].attempts.length, 3);
  assert.equal(first.takeovers, 1);
  assert.equal(first.cost_evidence.worker.known_subtotal, 3);
  assert.deepEqual(first.cost_evidence.worker.missing_session_ids, ["s3"]);
  assert.deepEqual(first.cost_evidence.orchestrator.excluded_record_ids, ["bill"]);
  assert.equal(JSON.stringify(data).includes("hidden"), false);
});

test("three full contributions go through a single simulated PR, including evidence integrity and a later target", async (t) => {
  const { repo, c, workers, call, freeze, review, config, root } = await fixture(t);
  const b = await freeze();
  const verified = await call("verify");
  const v = verified.verification;
  assert.ok(v.passed);
  const manifest = join(config.dataDir, v.evidence.dir, "manifest.json");
  const bytes = await readFile(manifest);
  await writeFile(manifest, Buffer.concat([bytes, Buffer.from(" ")]));
  await assert.rejects(review(v), /manifest|evidence/);
  await writeFile(manifest, bytes);
  await review(v);
  const bare = join(root, "remote.git");
  git(repo, "init", "--bare", "-q", bare);
  git(repo, "push", bare, verified.candidate_ref + ":refs/heads/joint");
  assert.equal(git(bare, "rev-parse", "refs/heads/joint"), v.commit);
  git(repo, "merge", "--no-ff", v.commit, "-m", "Merge joint PR");
  const merged_sha = git(repo, "rev-parse", "HEAD");
  git(repo, "commit", "--allow-empty", "-qm", "advance");
  const payload = {
    url: "https://example.test/o/r/pull/9",
    number: 9,
    state: "MERGED",
    mergeCommit: merged_sha,
    headRefOid: b.targetSha,
    isCrossRepository: false,
    baseRefName: "main",
  };
  c.gh.repoUrl = async () => "https://example.test/o/r";
  c.gh.viewPr = async () => payload;
  c.gh.checkRequired = async () => ["tests", "build"];
  const confirm = () => call("confirm", { merged_sha, pr_number: 9 });
  await assert.rejects(confirm(), /PR identity/);
  payload.headRefOid = v.commit;
  assert.equal((await confirm()).receipt.via, "github");
  assert.equal((await confirm()).receipt.mergedSha, merged_sha);
  const result = await c.report(workers.map((w) => w.id));
  assert.equal(result.delivered_demands, 1);
  assert.equal(result.demands[0].contributions, 3);
  assert.equal(result.demands[0].receipt.verificationId, v.id);
});

test("restart invalidates an unmerged permit but allows scoped cancellation", async (t) => {
  const { config, repo, call, freeze, control_keys, stop } = await fixture(t);
  const b = await freeze();
  const v = (await call("verify")).verification;
  await stop();
  const next = new Coordinator(config);
  await next.init();
  try {
    const input = { batch_id: b.id, control_keys };
    assert.equal((await next.batch({ ...input, action: "status" })).verification.id, v.id);
    await assert.rejects(next.resume(b.members[0].session_id), /pending batch/);
    await assert.rejects(
      next.batch({ ...input, action: "merge", verification_id: v.id }),
      /session|worker|restart|active/i,
    );
    assert.equal(git(repo, "rev-parse", "HEAD"), b.targetSha);
    await assert.rejects(next.batch({ ...input, action: "cancel", control_keys: {} }), /control_key/);
    await next.batch({ ...input, action: "cancel" });
    assert.equal(git(repo, "for-each-ref", "refs/pi-coffee/batches"), "");
  } finally {
    await next.stopAll();
  }
});
