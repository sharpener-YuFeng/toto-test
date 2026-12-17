'use strict';
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {start,demo} = require('../src/server');
const {loadSettings} = require('../src/core/settings');
const {setTimeout: wait} = require('node:timers/promises');
const path = require('node:path');
const fs = require('node:fs');

async function check() {
  const temp = fs.mkdtempSync(path.join(__dirname, '../.smoke-'));
  let service, browser;
  try {
    fs.mkdirSync(path.join(temp,'config'));
    fs.copyFileSync(path.join(__dirname,'../config/default.json'),path.join(temp,'config/default.json'));
    const settings = loadSettings({root:temp,env:{}});
    service = await start(settings);
    await assert.rejects(start(settings), /locked/);
    const api = 'http://127.0.0.1:4310/api/';
    const post = (route,input,extra={})=>fetch(api+route,{method:'POST',headers:{'content-type':'application/json',connection:'close',...extra},body:JSON.stringify(input)});
    const state = async()=> (await fetch(api+'state',{headers:{connection:'close'}})).json();
    assert.equal((await state()).cases.length,2);
    assert.equal((await post('case',demo[0],{origin:'https://example.org'})).status,403);
    assert.equal((await post('case',{...demo[0],data:{password:'example'}})).status,400);
    assert.equal((await post('run',{name:'control',steps:[{type:'api',path:'/api/state'}]})).status,400);
    assert.equal((await post('run',{name:'write',steps:[{type:'api',path:'/demo/api',method:'POST'}]})).status,403);
    assert.equal((await post('integrate',{kind:'ai',input:'demo'})).status,400);
    const spec = {name:'Smoke',data:{title:'Toto'},steps:demo.map(item=>({...item.steps[0],contains:'{{title}}'}))};
    assert.equal((await post('case',spec)).status,200);
    const response = await post('run',spec);
    assert.equal(response.status,202);
    const {id} = await response.json();
    for (let i=0;i<150;i++) {
      const run = (await state()).runs.find(r=>r.id===id);
      if (!['queued','running'].includes(run.status)) {
        console.log(JSON.stringify(run));
        assert.equal(run.status,'passed');
        break;
      }
      await wait(250);
    }
    await service.close();
    service = await start(settings);
    const result = await state();
    assert.equal(result.runs[0].status,'passed');
    assert.equal(result.cases.length,3);
    browser = await chromium.launch();
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto('http://127.0.0.1:4311/');
    await page.waitForFunction(()=>document.querySelector('#count-passed')?.textContent==='1');
    await page.click('[data-nav="cases"]');
    await page.locator('#case-library').getByText('Smoke',{exact:true}).first().click();
    await page.waitForFunction(()=>document.querySelector('#case-name').value==='Smoke');
    assert.deepEqual(errors,[]);
    console.log('Dashboard, case editing, HTTP guards and restart OK');
  } finally {
    await browser?.close();
    await service?.close();
    fs.rmSync(temp,{recursive:true});
  }
}
check().catch(e=>{ console.error(e); process.exitCode=1; });
