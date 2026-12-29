import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator } from "../dist/manager.js";
import { loadConfig } from "../dist/config.js";
import { JobStore, budgetReason, classifyFailure, scheduleSchema } from "../dist/scheduler.js";
import { observeCi } from "../dist/ci-watch.js";

const scopeKey = "Q".repeat(40);
const opts = { scopeKey, controlKey: "K".repeat(40), prompt: "private work", schedule: { resources: ["port:4100"] } };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-queue-"));
  const config = loadConfig({ dataDir: root, workspaceRoot: join(root, "work"), autoClean: false });
  const coord = new Coordinator(config);
  await coord.init();
  t.after(async () => { await coord.stopAll(); await rm(root, { recursive: true, force: true }); });
  return { coord, root, config };
}

test("waiting queue survives restart with no plaintext keys, waits for resources, honors drain and priority", async t => {
  const { coord, root, config } = await fixture(t);
  const a = await coord.enqueue(opts);
  const b = await coord.enqueue({ ...opts, schedule: { priority: 5 } });
  const file = join(root,"queue",a.id + ".json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(file, "utf8"), /K{40}|Q{40}/);
  assert.doesNotMatch(await readFile(join(root, "state.json"), "utf8"), /private work|K{40}|Q{40}/);
  await coord.stopAll();
  const fresh = new Coordinator(config);
  await fresh.init();
  try {
    const starts = [];
    fresh.spawn = async req => starts.push(req.reservedId);
    fresh.drain("start");
    await fresh.dispatchQueued();
    assert.equal(starts.length,0);
    fresh.drain("cancel");
    fresh.allocating.add("port:4100");
    await fresh.dispatchQueued();
    assert.deepEqual(starts, [b.id]);
    assert.equal(fresh.queueStatus(scopeKey,a.id)[0].reason,"resource");
    fresh.allocating.clear();
    await Promise.all([fresh.dispatchQueued(),fresh.dispatchQueued()]);
    assert.deepEqual(starts, [b.id,a.id]);
    assert.doesNotMatch(await readFile(file,"utf8"), /private work/);
    const next = await fresh.enqueue(opts);
    assert.notEqual(next.id, a.id);
    assert.notEqual(next.id, b.id);
  } finally { await fresh.stopAll(); }
});

test("queue cancellation, failed dependency and status are scoped", async t => {
  const { coord } = await fixture(t);
  const a = await coord.enqueue(opts);
  assert.deepEqual(coord.queueStatus("wrong"), []);
  await assert.rejects(coord.enqueue({ ...opts, scopeKey: "R".repeat(40), blocked_by:[a.id] }), /scope/);
  const b = await coord.enqueue({ ...opts, blocked_by:[a.id] });
  await assert.rejects(coord.cancelQueued(scopeKey, a.id, "wrong"), /credentials/);
  await coord.cancelQueued(scopeKey, a.id, opts.controlKey);
  await coord.dispatchQueued();
  assert.equal(coord.queueStatus(scopeKey,b.id)[0].reason,"dependency_failed");
  assert.equal(await coord.vault.read(a.id),undefined);
});

test("dependency dispatch waits for a verified delivery, then starts exactly once", async t => {
  const { coord } = await fixture(t);
  const a = await coord.enqueue(opts);
  const b = await coord.enqueue({ ...opts, blocked_by:[a.id] });
  const started = [];
  coord.spawn = async req => {
    started.push(req.reservedId);
    coord.history.push({ id:req.reservedId, scopeKeyHash:req.scopeKeyHash, status:"idle" });
  };
  try {
    await coord.dispatchQueued();
    assert.deepEqual(started, [a.id]);
    assert.equal(coord.queueStatus(scopeKey,b.id)[0].reason,"dependency");
    coord.history[0].integration = { mergedSha:"a".repeat(40) };
    await coord.dispatchQueued(); await coord.dispatchQueued();
    assert.deepEqual(started, [a.id,b.id]);
  } finally { coord.history.length = 0; }
});

test("a modified request cannot run and an interrupted dispatch never silently replays", async t => {
  const { coord, root } = await fixture(t);
  const a = await coord.enqueue(opts);
  const job = coord.queue.jobs.get(a.id);
  assert.throws(() => coord.queue.verify({ ...job, options:{ ...job.options, prompt:"modified" } }, opts), /payload/);
  coord.queue.save({ ...job, state:"dispatching" });
  const fresh = new JobStore(root);
  fresh.load(new Set());
  assert.equal(fresh.list(scopeKey)[0].state,"needs_review");
  assert.deepEqual(fresh.pending(),[]);
});

test("resource names canonicalize, budget boundaries are inclusive and unknown prices do not imply free work", () => {
  assert.deepEqual(scheduleSchema.parse({resources:["DB:Sales"]}).resources,["db:sales"]);
  for (const bad of [{resources:["port:080"]},{resources:["port:99999"]},{max_tokens:0},{max_retries:2},{max_usd:-1},{arbitrary:true}])
    assert.equal(scheduleSchema.safeParse(bad).success,false);
  const schedule = {max_tokens:10,max_turns:2,max_usd:1};
  assert.equal(budgetReason({schedule, turns:2}),"turns");
  assert.equal(budgetReason({schedule, tokens:{input:4,output:6}}),"tokens");
  assert.equal(budgetReason({schedule, cost:1}),"usd");
  assert.equal(budgetReason({schedule, cost:0, tokens:{total:2}}),"unpriced");
  assert.equal(budgetReason({schedule, cost:0.5, turns:1}),undefined);
  assert.equal(classifyFailure("429 rate limited"),"rate_limit");
  assert.equal(classifyFailure("HTTP 503"),"transient");
  assert.equal(classifyFailure("401 api key 503"),"authorization");
  assert.equal(classifyFailure("quota exceeded 429"),"request");
});

test("CI feedback is deduplicated and ignores a check whose head changed in flight", async t => {
  const {coord} = await fixture(t);
  const meta = {id:"s4",pendingQuestions:[],status:"idle",branch:"pi/s4",pr:{url:"url",number:2,head:"abc",verificationId:"v"},
    verification:{id:"v",workerSha:"abc",targetBranch:"main"},ci:{state:"watching",head:"abc",changes:0}};
  let head = "abc";
  const forge = {pullUrl:async()=>"url",viewPr:async()=>({url:"url",number:2,state:"OPEN",headRefOid:head,
    baseRefName:"main",headRefName:"pi/s4",isCrossRepository:false}), checkRequired:async()=>["verify"]};
  coord.gh = forge;
  coord.runtimes.set("s4",{meta});
  try {
    await coord.pollCi(); await coord.pollCi();
    assert.equal(meta.ci.changes,1);
    assert.equal(meta.ci.state,"passed");
    const first = await coord.wait(["s4"],"ci",0);
    assert.equal(first.sessions[0].resources,undefined,"no process counters for metadata-only sessions");
    assert.equal(first.timedOut,false);
    const notice = first.sessions[0].ci.noticeId;
    assert.ok(notice);
    assert.equal((await coord.wait(["s4"],"ci",0,[notice])).timedOut,true);
    forge.checkRequired = async()=>{throw Error("Gitea checks: ci:failure");};
    await coord.pollCi();
    assert.equal(meta.ci.state,"failed");
    assert.notEqual(meta.ci.noticeId,notice);
    forge.checkRequired = async()=>{head = "another"; return ["verify"];};
    assert.equal(await observeCi(forge,meta),"stale");
  } finally { coord.runtimes.clear(); }
});
