'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {createRequire}=require('node:module');
const root=path.resolve(__dirname,'../..');

// Execute the production loader with POSIX paths and a case-sensitive in-memory filesystem.
// The OS kernel, SQLite and browser stay native to the test host.
for(const platform of ['linux','darwin']) test(platform+' configuration simulation: POSIX paths, env and no DPAPI',()=>{
  const base=platform==='linux'?'/home/test/项目 A':'/Volumes/work/项目 A';
  const file=path.join(root,'src/core/settings.js');
  const modules=createRequire(file);
  const data=new Map([
    [base+'/.env','TOTO_ENVIRONMENT=staging\nTOTO_PROJECT=sample'],
    [base+'/config/local.json',JSON.stringify({dataDir:'./output/../运行数据',port:4521})],
    [base+'/config/default.json',JSON.stringify(modules('../../config/default.json'))]
  ]);
  const injected={
    'node:path':path.posix,
    'node:fs':{readFileSync(name){
      if(data.has(name)) return data.get(name);
      throw Object.assign(new Error('missing'),{code:'ENOENT'});
    }},
    'node:child_process':{spawnSync(){assert.fail('DPAPI must not be started')}}
  };
  const component={exports:{}};
  const wrapper=vm.compileFunction(fs.readFileSync(file,'utf8'),['require','module','__dirname','process']);
  wrapper(name=>injected[name]??modules(name),component,base+'/src/core',{platform,env:{}});
  const {loadSettings,sealCredentials}=component.exports;
  const env={TOTO_AI_API_KEY:'demo-key',TOTO_PROJECT:'env'};
  const settings=loadSettings({env,argv:['--project','CLI']});
  assert.equal(settings.project,'CLI');
  assert.equal(settings.environment,'staging');
  assert.equal(settings.port,4521);
  assert.equal(settings.dataDir,base+'/运行数据');
  assert.equal(settings.integrations.ai.token,env.TOTO_AI_API_KEY);
  assert.ok(!JSON.stringify(settings).includes(env.TOTO_AI_API_KEY));
  assert.throws(()=>sealCredentials({env,input:env}),{code:'INVALID_CONFIGURATION'});
  assert.throws(()=>loadSettings({env,argv:['--config','Config/local.json']}),{code:'INVALID_CONFIGURATION'});
});

test('portable import spelling and unambiguous file names',()=>{
  const all=[];
  function walk(dir){
    const names=new Set();
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      if(['node_modules','.git','dist','var'].includes(entry.name))continue;
      const key=entry.name.normalize('NFC').toLowerCase();
      assert.ok(!names.has(key),entry.name);names.add(key);
      const file=path.join(dir,entry.name);
      if(entry.isDirectory())walk(file);
      else all.push(file);
    }
  }
  walk(root);
  const files=new Set(all);
  for(const file of all.filter(p=>/\.(?:js|ts|cjs)$/.test(p))){
    const source=fs.readFileSync(file,'utf8');
    for(const [,rel] of source.matchAll(/(?:require\(\s*|\bfrom\s+|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g)){
      const dest=path.resolve(path.dirname(file),rel);
      assert.ok(['','.js','.ts','.json','.cjs','/index.js','/index.ts'].some(ext=>files.has(path.normalize(dest+ext))),file+' => '+rel);
    }
  }
});
