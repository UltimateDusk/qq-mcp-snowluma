import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';

if(process.platform!=='win32')process.exit(0);
const root=await fs.mkdtemp(path.join(os.tmpdir(),'qq watch '));
const scripts=path.join(root,'scripts');
await fs.mkdir(scripts);
await fs.mkdir(path.join(root,'config'));
const file=path.join(scripts,'keepalive.ps1');
await fs.copyFile('scripts/keepalive.ps1',file);
const listen=(server,port=0)=>new Promise(resolve=>server.listen(port,'127.0.0.1',()=>resolve(server.address().port)));
const close=async server=>{if(server.listening)await new Promise(r=>server.close(r));};
let online=false,attempts=[];
const mcp=http.createServer((req,res)=>{
  assert.equal(req.headers.authorization,'Bearer mock');
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({ready:true,transport:'stateless-streamable-http'}));
});
const tunnel=http.createServer((req,res)=>res.end('ready'));
const local=http.createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json');
  if(req.url.startsWith('/launch/')){
    const kind=req.url.split('/').pop();
    attempts.push(kind);
    if(kind==='mcp'&&!mcp.listening)await listen(mcp,port);
    if(kind==='tunnel'&&!tunnel.listening)await listen(tunnel,health);
    res.end('{}');return;
  }
  assert.equal(req.headers.authorization,'Bearer test');
  res.end(JSON.stringify({status:'ok',data:{online,user_id:10000}}));
});
const port=await listen(mcp),health=await listen(tunnel),onebot=await listen(local);
await close(mcp);await close(tunnel);
const run=async action=>(await promisify(execFile)('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',file,'-Action',action],{windowsHide:true,timeout:30000})).stdout;
const waitFor=async fn=>{
  for(let i=0;i<160;i++){if(await fn())return;await sleep(250);}
  throw Error('Watch timeout '+JSON.stringify(attempts)+' '+await fs.readFile(path.join(root,'keepalive.log'),'utf8'));
};
try{
  const cfg={QQ_MCP_HTTP_PORT:port,QQ_MCP_DATA_DIR:root,QQ_MCP_AUTH_FILE:path.join(root,'auth'),QQ_ONEBOT_CONFIG:path.join(root,'bot.json'),QQ_EXPECTED_ACCOUNT:'10000',QQ_TUNNEL_PROFILE:'qq-watch-test-'+port,QQ_TUNNEL_HEALTH_PORT:health,QQ_TUNNEL_SCRIPT:path.join(scripts,'tunnel.ps1'),QQ_PROXY_PORT:onebot,QQ_MCP_NODE:process.execPath};
  await fs.writeFile(path.join(root,'config/local.ps1'),'\uFEFF'+Object.entries(cfg).map(([k,v])=>"$env:"+k+" = '"+String(v).replaceAll("'","''")+"'").join('\n'));
  await fs.writeFile(cfg.QQ_MCP_AUTH_FILE,'Bearer mock');
  await fs.writeFile(cfg.QQ_ONEBOT_CONFIG,JSON.stringify({networks:{httpServers:[{enabled:true,name:'qq-mcp-local',host:'127.0.0.1',port:onebot,accessToken:'test'}]}}));
  for(const [script,name] of [['start-http','mcp'],['tunnel','tunnel']]){
    await fs.writeFile(path.join(scripts,script+'.ps1'),"Invoke-RestMethod -Uri 'http://127.0.0.1:"+onebot+"/launch/"+name+"' | Out-Null");
  }
  await run('Start');
  await waitFor(async()=> (await fs.readFile(path.join(root,'keepalive.log'),'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return '';})).includes('waiting_for_qq'));
  assert.deepEqual(attempts,[]);
  online=true;
  await run('Start');
  await waitFor(()=>tunnel.listening);
  assert.deepEqual(attempts,['mcp','tunnel']);
  assert.equal(JSON.parse(await run('Status')).watching,true);
  await waitFor(async()=> (await fs.readFile(path.join(root,'keepalive.log'),'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return '';})).includes(' ready'));
  await close(tunnel);
  await close(mcp);
  await waitFor(()=>tunnel.listening);
  assert.deepEqual(attempts,['mcp','tunnel','mcp','tunnel']);
  await run('Stop');
  assert.equal(JSON.parse(await run('Status')).watching,false);
  assert.ok(mcp.listening&&tunnel.listening);
  console.log('PASS offline gate, singleton, both listeners restored, watcher stopped separately');
}finally{
  await run('Stop').catch(()=>{});
  for(const server of [mcp,tunnel,local])await close(server);
  await fs.rm(root,{recursive:true,force:true});
}
