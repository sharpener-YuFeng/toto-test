'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {start}=require('../../src/server');
const {cli}=require('../../src/cli');
const {loadSettings}=require('../../src/core/settings');
const {chromium}=require('playwright');

for(const brand of ['Lumina','Turtino']) test('Toto preserves '+brand+' data and updates only unmodified examples',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'toto-upgrade-'));
  let app;
  t.after(async()=>{await app?.close();fs.rmSync(dir,{recursive:true})});
  const settings=loadSettings({root:dir,env:{LUMINA_PORT:String(await free(t)),LUMINA_UI_PORT:String(await free(t)),LUMINA_PROJECT:'prior',TOTO_PROJECT:'new'}});
  assert.equal(settings.project,'new');
  fs.mkdirSync(settings.dataDir);
  const file=path.join(settings.dataDir,brand.toLowerCase()+'.db');
  const db=new (require('node:sqlite').DatabaseSync)(file);
  db.exec('CREATE TABLE cases(name TEXT PRIMARY KEY,spec TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1)');
  const [first,second]=require('../../src/server').demo;
  const insert=db.prepare('INSERT INTO cases(name,spec) VALUES (?,?)');
  insert.run(first.name,JSON.stringify(first).replace('Toto',brand));
  insert.run(second.name,JSON.stringify({...second,data:{custom:true}}));
  db.close();
  app=await start(settings);
  const base='http://127.0.0.1:'+settings.port;
  const {cases}=await (await fetch(base+'/api/state')).json();
  assert.equal(cases[0].steps[0].contains,'Toto');
  assert.equal(cases[0]._revision,2);
  assert.equal(cases[1].data.custom,true);
  assert.equal(fs.existsSync(path.join(settings.dataDir,'toto.db')),false);
  assert.match((await fetch(base+'/toto.svg')).headers.get('content-type'),/image\/svg/);
});

async function bind(t,handler) {
  const server=http.createServer(handler);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  return server;
}
async function free(t) {
  const s=await bind(t);
  const port=s.address().port;
  await new Promise(resolve=>s.close(resolve));
  return port;
}
function temporaryRoot(t,close){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'toto 空格-'));
  t.after(async()=>{await close?.(); fs.rmSync(root,{recursive:true,force:true})});
  return root;
}

test('real loopback: write approval, CLI reporting, two editors, metadata and offline Wiki',async t=>{
  let service;
  const root=temporaryRoot(t,()=>service?.close());
  let calls=0;
  const target=await bind(t,(req,res)=>{calls++;res.end('saved')});
  const env={TOTO_TARGET_URL:'http://127.0.0.1:'+target.address().port,
    TOTO_ALLOW_WRITES:'true',TOTO_PORT:String(await free(t)),TOTO_UI_PORT:String(await free(t)),
    TOTO_DATA_DIR:root};
  const settings=loadSettings({root,env});
  service=await start(settings);
  const url='http://127.0.0.1:'+env.TOTO_PORT+'/api/';
  const post=(key,input)=>fetch(url+key,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
  const state=async()=> (await fetch(url+'state')).json();
  const spec={name:'Local',steps:[{type:'api',method:'POST',path:'/test',contains:'saved'}]};
  assert.equal((await post('run',spec)).status,403);
  assert.equal((await post('case',{...spec,steps:[{type:'invalid'}]})).status,400);
  const saved=(await (await post('case',spec)).json()).case;
  assert.equal(saved._revision,1);
  assert.equal((await post('case',spec)).status,409);
  assert.equal((await state()).cases.at(-1)._revision,1);
  const plan=await cli(['plan','--name',spec.name],env);
  assert.equal((await post('execute',{id:plan.id})).status,409);
  assert.equal(calls,0);
  const approved=await cli(['approve','--plan-id',plan.id,'--by','local-user'],env);
  assert.equal(approved.status,'approved');
  const run=await cli(['run','--plan-id',plan.id],env);
  assert.equal((await post('execute',{id:plan.id})).status,409);
  for(let i=0;i<100;i++){
    if((await state()).runs[0].status==='passed')break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.equal((await cli(['report','--run-id',run.id],env)).status,'passed');
  assert.equal(calls,1);
  assert.equal((await cli(['storage:check'],env)).integrity,'ok');
  assert.equal((await cli(['status'],env)).plans[0].runId,run.id);
  assert.deepEqual(await cli(['wiki:search','--query','test'],env),[]);
  assert.equal((await cli(['wiki:reindex'],env)).indexed,0);
  assert.equal((await cli(['wiki:check-links'],env)).checked,0);
  assert.equal((await post('wiki',{action:'read',input:'123'})).status,404);
  assert.equal((await post('case',{...saved,data:{new:true}})).status,200);
  assert.equal((await post('case',saved)).status,409);
  assert.equal((await state()).cases.at(-1)._revision,2);
});

test('busy UI port does not strand the API port or SQLite lease',async t=>{
  const root=temporaryRoot(t);
  const busy=await bind(t);
  const opts=loadSettings({root,env:{TOTO_PORT:String(await free(t)),TOTO_UI_PORT:String(busy.address().port)}});
  await assert.rejects(start(opts),{code:'EADDRINUSE'});
  await new Promise(resolve=>busy.close(resolve));
  const service=await start(opts);
  await service.close();
});

test('Chromium and live server: explicit approval dispatches one local fixture write, report matches',async t=>{
  let service,browser;
  const root=temporaryRoot(t,async()=>{await browser?.close();await service?.close()});
  const calls=[];
  const target=await bind(t,(req,res)=>{calls.push([req.method,req.url]);res.end('Toto')});
  const url='http://127.0.0.1:'+target.address().port;
  const opts=loadSettings({root,env:{TOTO_TARGET_URL:url,TOTO_ALLOW_WRITES:'true',
    TOTO_PORT:String(await free(t)),TOTO_UI_PORT:String(await free(t))}});
  service=await start(opts);
  browser=await chromium.launch();
  const page=await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:'+opts.uiPort+'/');
  await page.click('[data-nav="cases"]');
  await page.locator('#case-library strong').first().waitFor();
  await page.fill('#case-name','Approval demo');
  await page.fill('[data-field="path"]','/fixture');
  await page.fill('[data-field="method"]','POST');
  await page.click('button[name="run"]');
  await page.locator('#plan-target').waitFor();
  assert.equal(await page.locator('#plan-target').textContent(),url);
  assert.deepEqual(calls,[]);
  await page.click('#plan-approve');
  await page.locator('#evidence pre').filter({hasText:'HTTP 200'}).waitFor();
  const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'下载报告 JSON'}).click()]);
  const report=JSON.parse(fs.readFileSync(await download.path(),'utf8'));
  assert.deepEqual(report,service.runner.list()[0]);
  assert.equal(report.status,'passed');
  assert.deepEqual(calls,[['POST','/fixture']]);
});
