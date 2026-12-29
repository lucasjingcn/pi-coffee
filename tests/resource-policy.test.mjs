import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {loadConfig} from '../dist/config.js';
import {planTask,nextAction} from '../dist/automation.js';
import {budgetReason,tokenUsage} from '../dist/scheduler.js';
import {captureWorkerProcess} from '../dist/worker-process.js';
import {sampleWorkers,processLoads,testEnv} from '../dist/resources.js';
import {unsafeSearch} from '../dist/search-scope.js';
const unix={skip:process.platform==='win32'};
test('automatic budgets separate cache reads without weakening explicit total, cost or turn limits',async()=>{
 const config=loadConfig({automation:true});
 const {schedule}=await planTask(config,{});
 const tokens={input:108978,output:18108,cacheRead:1491392,total:1618478};
 assert.equal(tokenUsage(tokens).work,127086);
 assert.equal(budgetReason({schedule,tokens}),undefined);
 assert.equal(budgetReason({schedule,tokens:{cacheRead:12800000}}),'cache_read_tokens');
 assert.equal(budgetReason({schedule,tokens:{total:1600000}}),'work_tokens');
 assert.equal(budgetReason({schedule,tokens:{cacheWrite:1600000}}),'work_tokens');
 assert.equal(budgetReason({schedule,tokens,turns:80}),'turns');
 assert.equal(budgetReason({schedule:{...schedule,max_usd:1},tokens,cost:1.1}),'usd');
 const plan=await planTask(config,{schedule:{max_tokens:1600000}});
 assert.equal(budgetReason({schedule:plan.schedule,tokens}),'tokens');
 assert.equal(plan.schedule.max_work_tokens,undefined);
 assert.equal(tokenUsage({total:20,cacheRead:15,input:12,output:5}).work,17);
 assert.equal(nextAction({status:"working",pendingQuestions:[],resources:{slow:true}}),"inspect_tool");
});
test('process sampling checks ownership and excludes siblings, zombies and PID reuse',()=>{
 const root={pid:77,started:'start time',platform:process.platform};
 const table=['77 1 77 S 1.2 41 start time','78 77 78 R 99.9 11 start time','79 78 78 S 2.0 8 start time',
   '80 77 77 Z 0.1 99 start time','81 1 77 S 30.0 300 start time'].join('\n');
 assert.deepEqual(processLoads(table,[root],10).get(77),{descendants:2,cpuPercent:103.1,rssKiB:60,sampledAt:10});
 assert.equal(processLoads(table,[{...root,started:'other'}]).size,0);
 assert.equal(processLoads(table.replace('77 1 77','77 1 71'),[root]).size,0);
});
test('live worker group shows descendants and disappears on exit',unix,async()=>{
 const child=spawn(process.execPath,['-e',"const p=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},10000)']);console.log('ready');process.stdin.once('end',()=>p.kill());process.stdin.resume()"],{detached:true});
 try {
  await once(child.stdout,'data');
  const identity=await captureWorkerProcess(child.pid);
  const load=(await sampleWorkers([identity])).get(child.pid);
  assert.ok(load.rssKiB>0);
  assert.equal(load.descendants,1);
  child.stdin.end();await once(child,'exit');
  assert.equal((await sampleWorkers([identity])).size,0);
 } finally { if(child.exitCode===null)child.stdin.end() }
});
test('native test limits are scoped and preserve smaller existing settings',()=>{
 assert.equal(loadConfig({automation:true}).testParallelism,2);
 assert.equal(loadConfig({automation:false}).testParallelism,0);
 assert.throws(()=>loadConfig({testParallelism:0.5}));
 assert.equal(testEnv(3,{GOMAXPROCS:'1'}).GOMAXPROCS,'1');
 assert.equal(testEnv(3,{CARGO_BUILD_JOBS:'24'}).CARGO_BUILD_JOBS,'3');
 assert.deepEqual(testEnv(0),{});
});
test('managed node --test limits actual parallel files and keeps project arguments',unix,()=>{
 const dir=mkdtempSync(join(tmpdir(),'coffee-node-test-'));
 try {
  const env={...process.env,...testEnv(1)};
  delete env.NODE_TEST_CONTEXT;
  const files=['a.test.mjs','b.test.mjs','c.test.mjs'];
  for (const file of files) writeFileSync(join(dir,file),"import {mkdirSync,rmdirSync} from 'node:fs'; mkdirSync('one');await new Promise(r=>setTimeout(r,70));rmdirSync('one');");
  const run=(args)=>execFileSync('node',args,{cwd:dir,env,encoding:'utf8'});
  run(['--test',...files]);
  run(['--test','--test-concurrency=1',...files]);
  assert.equal(run(['-p','42']).trim(),'42');
 }finally{rmSync(dir,{recursive:true,force:true})}
});
test('literal searches reject sibling roots while allowing quoted patterns and local pipelines',()=>{
 for (const cmd of ['rg "a/../b" .','grep -rn "/api" src | head','rg -g "*.ts" -e "/endpoint" src','find . -type f','echo grep -r x ..'])
  assert.equal(unsafeSearch(process.cwd(),cmd),false,cmd);
 for (const cmd of ['grep -rn needle ..','rg --files "$HOME"','find ../other','cd .. && rg x .','rg abc /','/usr/bin/grep --recursive x ../s123/'])
  assert.equal(unsafeSearch(process.cwd(),cmd),true,cmd);
});
test('proxy survives healthy idle time and exits after losing a parent even with inherited stdin', {...unix,timeout:16000}, async()=>{
 const relay=spawn(process.execPath,['-e', "const p=require('node:child_process').spawn(process.execPath,['dist/stdio-proxy.js'],{stdio:['inherit','inherit','inherit']});console.log(p.pid);setInterval(()=>{},10000)"]);
 const pid=Number(String((await once(relay.stdout,'data'))[0]).trim());
 const exit=once(relay.stdout,'end');
 try {
  await delay(5500);
  process.kill(pid,0);
  relay.kill();
  await exit;
 } finally {relay.stdin.end();if(relay.exitCode===null) relay.kill()}
});
