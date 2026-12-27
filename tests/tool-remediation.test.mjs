import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../dist/mailbox.js";
import { Coordinator } from "../dist/manager.js";
import { loadConfig } from "../dist/config.js";
import { resolveRepoIdentity } from "../dist/lock-repo.js";
import { pushBranch } from "../dist/worktree.js";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function bareRefs(bare) {
  const raw = execFileSync("git", ["--git-dir", bare, "for-each-ref", "--format=%(refname:short)", "refs/heads"], {
    encoding: "utf8",
    env: GIT_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return raw ? raw.split(/\r?\n/) : [];
}

async function pushFixture(remotes, fn) {
  const root = await mkdtemp(join(tmpdir(), "pi-push-remediation-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  await writeFile(join(repo, "base.txt"), "base\n");
  git(repo, "add", "base.txt");
  git(repo, "commit", "-qm", "base");
  for (const name of remotes) {
    const bare = join(root, `${name}.git`);
    execFileSync("git", ["init", "--bare", "-q", bare], { env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
    git(repo, "remote", "add", name, bare);
  }
  try {
    await fn({
      root,
      repo,
      bare: (name) => join(root, `${name}.git`),
      refs: (name) => bareRefs(join(root, `${name}.git`)),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("pushBranch follows Git push-remote precedence and lets an explicit remote win", () =>
  pushFixture(["high", "default", "branch", "explicit"], async ({ repo, refs }) => {
    git(repo, "branch", "pi/precedence");
    git(repo, "config", "branch.pi/precedence.pushRemote", "high");
    git(repo, "config", "remote.pushDefault", "default");
    git(repo, "config", "branch.pi/precedence.remote", "branch");

    await pushBranch(repo, undefined, "pi/precedence");
    assert.deepEqual(refs("high"), ["pi/precedence"]);
    assert.deepEqual(refs("default"), []);

    git(repo, "config", "--unset", "branch.pi/precedence.pushRemote");
    await pushBranch(repo, undefined, "pi/precedence");
    assert.deepEqual(refs("default"), ["pi/precedence"]);
    assert.deepEqual(refs("branch"), []);

    git(repo, "config", "--unset", "remote.pushDefault");
    await pushBranch(repo, undefined, "pi/precedence");
    assert.deepEqual(refs("branch"), ["pi/precedence"]);

    await pushBranch(repo, "explicit", "pi/precedence");
    assert.deepEqual(refs("explicit"), ["pi/precedence"]);
  }));

test("pushBranch falls back to a sole remote and fails closed for zero or multiple remotes", async () => {
  await pushFixture(["only"], async ({ repo, refs }) => {
    git(repo, "branch", "pi/single");
    await pushBranch(repo, undefined, "pi/single");
    assert.deepEqual(refs("only"), ["pi/single"]);
  });

  await pushFixture([], async ({ repo }) => {
    git(repo, "branch", "pi/none");
    await assert.rejects(pushBranch(repo, undefined, "pi/none"), /no Git remote is configured/);
  });

  await pushFixture(["origin", "gitea227"], async ({ repo, refs }) => {
    git(repo, "branch", "pi/ambiguous");
    await assert.rejects(
      pushBranch(repo, undefined, "pi/ambiguous"),
      /multiple Git remotes are configured.*pass remote explicitly or configure remote\.pushDefault/,
    );
    assert.deepEqual(refs("origin"), []);
    assert.deepEqual(refs("gitea227"), []);
  });
});

test("Coordinator.push omits remote safely and defaults omitted branch to the controlled worker branch", () =>
  pushFixture(["origin", "gitea227"], async ({ root, repo, refs }) => {
    git(repo, "branch", "pi/test");
    git(repo, "config", "remote.pushDefault", "gitea227");
    const coord = new Coordinator(loadConfig({
      dataDir: join(root, "data"),
      workspaceRoot: join(root, "worktrees"),
      defaultRepo: repo,
      autoClean: false,
      allowPush: true,
    }));
    coord.runtimes.set("s1", {
      meta: { id: "s1", repo, worktree: repo, branch: "pi/test", status: "idle" },
      repoIdentity: resolveRepoIdentity(repo),
    });

    await coord.push("s1");
    assert.deepEqual(refs("gitea227"), ["pi/test"]);
    assert.deepEqual(refs("origin"), [], "the unconfigured GitHub remote must stay untouched");

    await assert.rejects(coord.push("s1", "origin", "pi/other"), /controlled worker branch/);
    assert.deepEqual(refs("origin"), []);

    await coord.push("s1", "origin", "main");
    assert.deepEqual(refs("origin"), ["main"]);
  }));

test("Coordinator.push requires the global allow-push opt-in before touching any remote", () =>
  pushFixture(["only"], async ({ root, repo, refs }) => {
    git(repo, "branch", "pi/test");
    const coord = new Coordinator(loadConfig({
      dataDir: join(root, "data"),
      workspaceRoot: join(root, "worktrees"),
      defaultRepo: repo,
      autoClean: false,
      allowPush: false,
    }));
    coord.runtimes.set("s1", {
      meta: { id: "s1", repo, worktree: repo, branch: "pi/test", status: "idle" },
      repoIdentity: resolveRepoIdentity(repo),
    });
    await assert.rejects(coord.push("s1"), /PI_COFFEE_ALLOW_PUSH=0/);
    assert.deepEqual(refs("only"), []);
  }));

function tailCoordinator(entries) {
  const coord = new Coordinator(loadConfig({ autoClean: false }));
  coord.runtimes.set("s1", {
    meta: { id: "s1", status: "idle", lastEntryId: "newest-event" },
    client: {
      getEntries: async (since) => {
        const found = since ? entries.findIndex((entry) => entry.id === since) : -1;
        return { entries: entries.slice(found + 1), leafId: "leaf-newest" };
      },
    },
  });
  return coord;
}

test("tail pages oldest-first with a lossless cursor and distinguishes initial truncation", async () => {
  const entries = ["e1", "e2", "e3", "e4"].map((id) => ({ id, type: "message", text: id }));
  const coord = tailCoordinator(entries);

  const first = await coord.tail("s1", "start", 2);
  assert.deepEqual(first.entries.map((entry) => entry.id), ["e1", "e2"]);
  assert.equal(first.nextCursor, "e2");
  assert.equal(first.lastEntryId, "e2");
  assert.equal(first.leafId, "leaf-newest");
  assert.equal(first.hasMore, true);
  assert.equal(first.truncatedBefore, false);
  assert.equal(coord.runtimes.get("s1").meta.lastEntryId, "newest-event",
    "a page cursor must not rewind the session's independently maintained newest-entry marker");

  const second = await coord.tail("s1", first.nextCursor, 2);
  assert.deepEqual(second.entries.map((entry) => entry.id), ["e3", "e4"]);
  assert.equal(second.nextCursor, "e4");
  assert.equal(second.hasMore, false);
  assert.equal(second.truncatedBefore, false);
  assert.deepEqual([...first.entries, ...second.entries], entries, "small pages must reconstruct the complete transcript");

  const empty = await coord.tail("s1", second.nextCursor, 2);
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.nextCursor, "e4", "an empty poll must not rewind the cursor");
  assert.equal(empty.lastEntryId, "e4");
  assert.equal(empty.hasMore, false);
  assert.equal(empty.truncatedBefore, false);

  const initial = await coord.tail("s1", undefined, 2);
  assert.deepEqual(initial.entries.map((entry) => entry.id), ["e3", "e4"]);
  assert.equal(initial.truncatedBefore, true);
  assert.equal(initial.nextCursor, "e4");
  assert.equal(initial.hasMore, false);
  assert.equal(initial.leafId, "leaf-newest");
});

test("tail refuses an entry without a safe cursor id", async () => {
  const coord = tailCoordinator([{ type: "message", text: "missing id" }]);
  await assert.rejects(coord.tail("s1", "start", 1), /no cursor id/);
  await assert.rejects(coord.tail("s1", undefined, 1), /no cursor id/);
});

test("Board.latest isolates key plus latest queries", () => {
  const board = new Board();
  board.post("scope-a", "A", "1", "s1");
  board.post("scope-a", "B", "2", "s1");
  board.post("scope-a", "A", "3", "s1");
  board.post("scope-b", "A", "9", "s1");

  assert.deepEqual(board.latest("scope-a", "A").map((entry) => [entry.key, entry.value]), [["A", "3"]]);
  assert.deepEqual(board.latest("scope-a", "missing"), []);
  assert.deepEqual(
    Object.fromEntries(board.latest("scope-a").map((entry) => [entry.key, entry.value])),
    { A: "3", B: "2" },
  );
  assert.deepEqual(board.latest("scope-b", "A").map((entry) => entry.value), ["9"]);
});

async function verifiedFixture(fn, { withRequirements = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-exec-proof-"));
  const repo = join(root, "repo");
  const worker = join(root, "worker");
  await mkdir(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "user.email", "test@example.invalid");
  await writeFile(join(repo, "src/item.txt"), "base\n");
  git(repo, "add", "src/item.txt");
  git(repo, "commit", "-qm", "base");
  const baseRef = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "-q", "-b", "pi/test", worker, baseRef);
  await writeFile(join(worker, "src/item.txt"), "changed\n");
  git(worker, "add", "src/item.txt");
  git(worker, "commit", "-qm", "worker change");

  const meta = {
    id: "s1",
    name: "exec proof fixture",
    repo,
    worktree: worker,
    cwd: worker,
    branch: "pi/test",
    baseRef,
    status: "idle",
    createdAt: 1,
    lastActivity: 1,
    pendingQuestions: [],
    spec: {
      goal: "change item",
      scope: ["src/item.txt"],
      ...(withRequirements ? { requirements: [{ id: "change", text: "Change src/item.txt to changed." }] } : {}),
    },
    acceptance: { files: [], hashes: {}, command: 'test "$(cat src/item.txt)" = changed' },
  };
  const config = loadConfig({
    dataDir: join(root, "data"),
    workspaceRoot: join(root, "workers"),
    defaultRepo: repo,
    autoClean: false,
  });
  const coord = new Coordinator(config);
  await coord.init();
  coord.runtimes.set(meta.id, {
    meta,
    client: {
      getState: async () => { throw new Error("offline"); },
      stop: async () => {},
      isStreaming: false,
      refreshStreaming: async () => {},
    },
    repoIdentity: resolveRepoIdentity(repo),
    lastNotifiedQuestionIds: new Set(),
  });
  try {
    await fn({ coord, meta, config, repo, worker });
  } finally {
    await coord.stopAll();
    await rm(root, { recursive: true, force: true });
  }
}

async function verifyAndReview(coord, meta) {
  const proof = await coord.verify("s1", undefined, 30_000);
  assert.equal(proof.passed, true, proof.failure);
  const review = await coord.review("s1", proof.id, {
    requirements: [{ id: "change", met: true, evidence: "src/item.txt contains changed and fixed acceptance passed." }],
    test_changes: [],
  });
  return { proof, review };
}

test("exec preserves proof and candidate review for a read-only diagnostic, and merge still succeeds", () =>
  verifiedFixture(async ({ coord, meta }) => {
    const { proof, review } = await verifyAndReview(coord, meta);
    const result = await coord.exec("s1", "git status --porcelain", 3_000);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.verificationPreserved, true);
    assert.equal(meta.verification, proof);
    assert.deepEqual(meta.candidateReview, review);
    assert.equal((await coord.merge("s1")).ok, true);
  }));

test("exec preserves proof before review, then the normal review gate still authorizes merge", () =>
  verifiedFixture(async ({ coord, meta }) => {
    const proof = await coord.verify("s1", undefined, 30_000);
    assert.equal(proof.passed, true, proof.failure);
    assert.equal(meta.candidateReview, undefined);
    const result = await coord.exec("s1", "git status --porcelain", 3_000);
    assert.equal(result.verificationPreserved, true);
    assert.equal(meta.verification, proof);
    assert.equal(meta.candidateReview, undefined);
    await coord.review("s1", proof.id, {
      requirements: [{ id: "change", met: true, evidence: "src/item.txt contains changed and fixed acceptance passed." }],
      test_changes: [],
    });
    assert.equal((await coord.merge("s1")).ok, true);
  }));

test("exec preserves a landed proof while its merge observation is still pending", () =>
  verifiedFixture(async ({ coord, meta, repo }) => {
    const proof = await coord.verify("s1", undefined, 30_000);
    assert.equal(proof.passed, true, proof.failure);
    git(repo, "merge", "--no-ff", "pi/test", "-m", "landed");
    proof.landedSha = git(repo, "rev-parse", "HEAD");
    proof.attributionTarget = proof.targetSha;
    const result = await coord.exec("s1", "git status --porcelain", 3_000);
    assert.equal(result.verificationPreserved, true);
    assert.equal(meta.verification, proof);
    assert.equal(meta.integration, undefined);
  }));

test("exec clears proof, integration and review after a persistent worktree write", () =>
  verifiedFixture(async ({ coord, meta }) => {
    const { proof, review } = await verifyAndReview(coord, meta);
    assert.ok(review);
    const result = await coord.exec("s1", "printf 'dirty\\n' >> src/item.txt", 3_000);
    assert.equal(result.code, 0);
    assert.equal(result.verificationPreserved, false);
    assert.equal(meta.verification, undefined);
    assert.equal(meta.integration, undefined);
    assert.equal(meta.candidateReview, undefined);
    assert.ok(proof.id);
    await assert.rejects(coord.merge("s1"), /pi_verify/);
  }));

for (const [label, mutate] of [
  ["task contract", async ({ meta }) => { meta.spec.goal = "changed after verification"; }],
  ["target branch", async ({ repo }) => {
    await writeFile(join(repo, "src/target.txt"), "moved\n");
    git(repo, "add", "src/target.txt");
    git(repo, "commit", "-qm", "target moved");
  }],
  ["evidence manifest", async ({ config, proof }) => {
    await appendFile(join(config.dataDir, proof.evidence.dir, "manifest.json"), "\n");
  }],
]) {
  test(`exec clears stale proof when the ${label} changes`, () =>
    verifiedFixture(async ({ coord, meta, config, repo }) => {
      const { proof } = await verifyAndReview(coord, meta);
      await mutate({ meta, config, repo, proof });
      const result = await coord.exec("s1", "git status --porcelain", 3_000);
      assert.equal(result.code, 0);
      assert.equal(result.verificationPreserved, false);
      assert.equal(meta.verification, undefined);
      assert.equal(meta.integration, undefined);
      assert.equal(meta.candidateReview, undefined);
    }));
}

test("exec without an existing proof keeps the legacy response shape and timeout behavior", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-exec-legacy-"));
  const coord = new Coordinator(loadConfig({ autoClean: false }));
  coord.runtimes.set("legacy", {
    meta: { id: "legacy", worktree: dir, status: "idle" },
    repoIdentity: "legacy-no-repo",
  });
  try {
    const ok = await coord.exec("legacy", "printf legacy", 2_000);
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout, "legacy");
    assert.equal(ok.timedOut, false);
    assert.equal(Object.hasOwn(ok, "verificationPreserved"), false);

    const timedOut = await coord.exec("legacy", "sleep 5", 100);
    assert.equal(timedOut.timedOut, true);
    assert.equal(Object.hasOwn(timedOut, "verificationPreserved"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
