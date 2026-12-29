import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../dist/config.js";
import { resolveRoute, routedClient } from "../dist/routing.js";
import { planTask, nextAction } from "../dist/automation.js";
import { Coordinator } from "../dist/manager.js";

const site = "http://forge.test:3000";
const cfg = (extra={}) => loadConfig({forge:"auto", automation:true, giteaUrl:site, ...extra});
function setup(t) {
  const root = mkdtempSync(join(tmpdir(),"coffee-auto-"));
  const repo = join(root,"repo");
  execFileSync("git",["init","-q","-b","main",repo]);
  const git = (...args) => execFileSync("git",args,{cwd:repo,encoding:"utf8"}).trim();
  git("config","user.name","Fixture");
  git("config","user.email","fixture@example.test");
  const save = (path,content) => {
    writeFileSync(join(repo,path),content);
    git("add",path);git("commit","-qm","fixture");
  };
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {repo,root,git,save};
}
test("one auto daemon distinguishes Gitea and GitHub without relying on remote names",async t=>{
  const {repo,git}=setup(t);
  git("remote","add","origin",site+"/org/project.git");
  const pick = ()=>resolveRoute(repo,"main",site);
  assert.equal((await pick()).kind,"gitea");
  git("remote","add","mirror","git@github.com:org/project.git");
  await assert.rejects(pick(),/unique/);
  git("config","remote.pushDefault","mirror");
  assert.equal((await pick()).web,"https://github.com/org/project");
  const gh=await routedClient(cfg(),repo,"main");
  assert.equal(gh.client.env().GH_REPO,"org/project");
  git("config","syncwatch.remote","origin");
  assert.equal((await pick()).remote,"origin");
  await assert.rejects(routedClient(cfg({giteaToken:""}),repo,"main"),/credential/);
  await assert.rejects(routedClient(cfg(),repo,"main",gh.web),/changed/);
  await assert.rejects(resolveRoute(repo,"main",site,"mirror"),/differs/);
  git("remote","set-url","--push","origin",site+"/org/other.git");
  await assert.rejects(pick(),/mismatched/);
});
test("unknown hosts, multiple push destinations and embedded credentials never reach a forge",async t=>{
  const {repo,git}=setup(t);
  git("remote","add","one","https://github.com/a/b.git");
  const pick=()=>resolveRoute(repo,"main",site);
  git("remote","set-url","--add","--push","one","https://github.com/a/b.git");
  git("remote","set-url","--add","--push","one","https://github.com/a/c.git");
  await assert.rejects(pick(),/mismatched/);
  git("config","--unset-all","remote.one.pushurl");
  for (const url of ["http://github.com/a/b","https://github.com.invalid/a/b","https://user:dummy@github.com/a/b","http://forge.test:123/a/b","file:///tmp/test","https://github.com/a/b/c"]) {
    git("remote","set-url","one",url);
    await assert.rejects(pick(),err=>!/dummy/.test(err.message)&&/unsupported/.test(err.message));
  }
});
test("auto Gitea authentication requires one private origin-specific entry", {skip:process.platform==="win32"},async t=>{
  const {repo,git,root}=setup(t);
  git("remote","add","x",site+"/org/p.git");
  const path=join(root,"credentials");
  const config=cfg({giteaCredentialFile:path,giteaToken:""});
  const create=()=>routedClient(config,repo,"main");
  writeFileSync(path,"http://user:dummy@forge.test%3A3000\n",{mode:0o600});
  const route=await create();
  assert.equal(await route.client.repoUrl(repo),site+"/org/p");
  assert.doesNotMatch(JSON.stringify(route),/dummy/);
  chmodSync(path,0o644);
  await assert.rejects(create(),/unsafe/);
  chmodSync(path,0o600);
  writeFileSync(path,"http://user:dummy@other.test%3A3000\n");
  await assert.rejects(create(),/unavailable/);
  symlinkSync(path,path+".link");
  await assert.rejects(routedClient({...config,giteaCredentialFile:path+".link"},repo,"main"),/unsafe/);
});
test("committed manifest selects a fixed command, scope and authorization set bounds",async t=>{
  const {repo,save}=setup(t);
  save("package.json",JSON.stringify({scripts:{test:"echo ok",verify:"PORT=4180 DB_NAME=Orders CACHE_NAMESPACE=UAT npm test"}}));
  const spec={purpose:"implementation",task_type:"mechanical",scope:["src"]};
  const p=await planTask(cfg(),{repo,spec});
  assert.equal(p.tier,"small");
  assert.equal(p.inferred_command,"npm run verify");
  assert.deepEqual(p.schedule.resources,["port:4180","db:orders","cache:uat"]);
  assert.equal(p.schedule.max_retries,0);
  const large=await planTask(cfg({autoMaxUsd:3}),{repo,spec:{...spec,task_type:"refactor"},retryAuthorized:true,schedule:{max_usd:8}});
  assert.equal(large.schedule.max_usd,3);
  assert.equal(large.schedule.max_retries,1);
  assert.ok(large.schedule.max_turns>p.schedule.max_turns);
  const review=await planTask(cfg(),{repo,spec:{...spec,purpose:"review"}});
  assert.equal(review.inferred_command,undefined);
  assert.ok(review.schedule.priority>p.schedule.priority);
  save("go.mod","module example.test/repo");
  assert.equal((await planTask(cfg(),{repo,spec})).acceptance,"manual");
  assert.equal((await planTask(cfg(),{repo,spec,baseRef:"HEAD~1"})).inferred_command,"npm run verify");
});
test("explicit checks and validator resource declarations win without exposing secrets",async t=>{
  const {repo,save}=setup(t);
  save("go.mod","module example.test/repo");
  assert.equal((await planTask(cfg(),{repo})).inferred_command,"go test ./...");
  const plan=await planTask(cfg(),{repo,acceptanceCommand:"serve --port 4001",schedule:{resources:["port:4001","db:x"],max_turns:4}});
  assert.equal(plan.inferred_command,undefined);
  assert.equal(plan.schedule.max_turns,4);
  assert.deepEqual(plan.schedule.resources,["port:4001","db:x"]);
  const chain=await planTask(cfg(),{repo,spec:{scope:[],validators:[{command:"true",env:{PGDATABASE:"Accounts",PORT:"6012",PASSWORD:"hidden"}}]}});
  assert.equal(chain.acceptance,"validators");
  assert.deepEqual(chain.schedule.resources,["db:accounts","port:6012"]);
  assert.doesNotMatch(JSON.stringify(chain),/hidden/);
  const acp=await planTask(cfg({runner:"acp",acpCommand:["test"]}),{repo,retryAuthorized:true});
  assert.equal(acp.schedule.max_retries,undefined);
  assert.equal(acp.schedule.max_turns,undefined);
});
test("automation queues busy tasks without side effects and never retries an unknown launch error",async t=>{
  const {root,repo,save}=setup(t);
  save("go.mod","module example.test/repo");
  const c=new Coordinator(cfg({dataDir:join(root,"data"),workspaceRoot:join(root,"work"),maxSessions:1,autoClean:false}));
  await c.init();
  try {
    const req={repo,scopeKey:"s".repeat(40),controlKey:"k".repeat(40),prompt:"work"};
    c.reserved=1;
    const waiting=await c.autoDispatch(req,false);
    assert.equal(waiting.queued.state,"waiting");
    assert.equal(c.runtimes.size,0);
    assert.equal(c.queue.jobs.get(waiting.queued.id).options.acceptanceCommand,"go test ./...");
    c.reserved=0;
    c.allocating.add("port:4501");
    const queued=await c.autoDispatch({...req,acceptanceCommand:"PORT=4501 npm test"},false);
    assert.equal(queued.queued.state,"waiting");
    c.spawn=async()=>{throw Error("uncertain after launch")};
    await assert.rejects(c.autoDispatch(req,false),/uncertain/);
    assert.equal(c.queue.pending().length,2);
    c.drain("start");
    await assert.rejects(c.autoDispatch(req,false),/draining/);
  } finally {await c.stopAll()}
});
test("handoff advice respects locks, budgets and verified delivery",()=>{
  const m={status:"error",pendingQuestions:[],handoff:{safeToTakeOver:true,locksReleased:true}};
  assert.equal(nextAction(m),"take_over");
  assert.equal(nextAction({...m,shutdownUnconfirmed:true}),"resolve_shutdown");
  assert.equal(nextAction({...m,budgetStop:"tokens"}),"review_budget");
  assert.equal(nextAction({...m,handoff:undefined,status:"idle",ci:{state:"failed"}}),"inspect_ci");
});

test("Python inference requires a framework signal and prefers configured pytest", async t => {
  const {repo,save}=setup(t);
  mkdirSync(join(repo,"tests"));
  save("pyproject.toml","[project]");
  save("tests/test_sample.py","def test_value(): pass");
  const command=async()=> (await planTask(cfg(),{repo})).inferred_command;
  assert.equal(await command(),undefined);
  save("tests/test_sample.py","class Sample(unittest.TestCase): pass");
  assert.equal(await command(),"python3 -m unittest discover -s tests");
  save("pyproject.toml","[tool.pytest.ini_options]");
  assert.equal(await command(),"python3 -m pytest");
});
