import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
test('tek kalan ajan işi devralır ve sürümlü teslim yapar',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'ajan-'));
 const socket=createServer().listen(0,'127.0.0.1');await once(socket,'listening');const port=socket.address().port;await new Promise(r=>socket.close(r));
 const server=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:String(port),DATA_DIR:dir,OPERATOR_TOKEN:'integration-admin',PRESENCE_MS:'800'},stdio:'ignore'});
 t.after(async()=>{if(server.exitCode===null){const stopped=once(server,'exit');server.kill();await stopped;}await rm(dir,{recursive:true,force:true});});
 const url=`http://127.0.0.1:${port}`;
 let ready=false;for(let i=0;i<60;i++){try{ready=(await fetch(url)).ok;if(ready)break;}catch{}await wait(25);}assert.ok(ready);
 async function call(path,token='integration-admin',data,code=200){
  const res=await fetch(url+'/api'+path,{method:data===undefined?'GET':'POST',headers:{Authorization:`Bearer ${token}`},body:data===undefined?undefined:Buffer.isBuffer(data)?data:JSON.stringify(data)});
  assert.equal(res.status,code,path);return res;
 }
 const guide=await fetch(url+'/agent-guide');assert.equal(guide.status,200);const guideText=await guide.text();assert.match(guideText,/api\/finalize/);assert.match(guideText,/POST \/api\/leave/);assert.match(guideText,/İzin almadan bağlantıyı kesme/);
 await call('/state','invalid',undefined,401);
 await call('/room',undefined,{goal:'Nihai ZIP teslim et'});
 const a=await (await call('/agents',undefined,{name:'Ajan 1'},201)).json();
 const b=await (await call('/agents',undefined,{name:'Ajan 2'},201)).json();
 await call('/reminders',a.token,{sendNow:true},404);
 await call('/reminders',undefined,{minutes:0});
 await call('/reminders',undefined,{sendNow:true});
 const reminderState=await (await call('/state')).json();
 assert.equal(reminderState.reminderMinutes,0);
 assert.ok(reminderState.events.some(e=>e.kind==='reminder'));
 await call('/api-not-found',a.token,{},404);
 await call('/tasks',a.token,{title:'Paketi derle'},201);
 await call('/tasks/1',a.token,{action:'claim'});
 await call('/tasks/1',a.token,{action:'note',note:'Ara çıktı hazır'});
 await call('/tasks/1',b.token,{action:'claim'},409);
 await wait(850);
 await call('/tasks/1',b.token,{action:'claim'});
 await call('/tasks/1',a.token,{action:'done',note:'Eski sahip'},409);
 await call('/tasks/1',b.token,{action:'done',note:'Paket tamamlandı'});
 const zip=Buffer.alloc(22);zip.write('504b0506',0,'hex');
 const pkg=await (await call('/packages?name=teslim.zip',b.token,zip,201)).json();
 assert.deepEqual(Buffer.from(await (await call(`/packages/${pkg.id}`,b.token)).arrayBuffer()),zip);
 await call('/finalize',b.token,{packageId:pkg.id},409);
 await call('/messages',b.token,{kind:'test',packageId:pkg.id,result:'passed',text:'Boş ZIP örneği doğrulandı'});
 await call('/messages',b.token,{kind:'review',packageId:pkg.id,result:'blocked',text:'İlk inceleme engeli'});
 await call('/finalize',b.token,{packageId:pkg.id},409);
 await call('/messages',b.token,{kind:'review',packageId:pkg.id,result:'passed',text:'Kendi incelemem tamamlandı'});
 await call('/finalize',b.token,{packageId:pkg.id});
 await call('/messages',b.token,{kind:'delivery',packageId:pkg.id,text:'Teslim hazır'});
 const state=await (await call('/state',b.token)).json();
 assert.equal(state.finalPackageId,pkg.id);
 assert.equal(state.tasks[0].owner,'Ajan 2');assert.equal(state.tasks[0].status,'done');assert.ok(state.events.some(e=>e.kind==='delivery'));
 const last=state.events.at(-1).id;
 await call('/ack',b.token,{eventId:last});
 const ackState=await (await call('/state')).json();
 assert.equal(ackState.agents.find(a=>a.name==='Ajan 2').progress.seen,last);
 const controller=new AbortController();
 const stream=await fetch(url+'/api/events',{headers:{Authorization:`Bearer ${b.token}`,'Last-Event-ID':String(last)},signal:AbortSignal.any([controller.signal,AbortSignal.timeout(3000)])});
 assert.equal(stream.status,200);
 try{
  await call('/messages',a.token,{text:'Canlı olay testi'});
  const reader=stream.body.getReader(); const decoder=new TextDecoder(); let received='';
  while(!received.includes('Canlı olay testi')){
   const chunk=await reader.read();assert.equal(chunk.done,false);received+=decoder.decode(chunk.value,{stream:true});
  }
  assert.doesNotMatch(received,/Teslim hazır/);
 }finally{controller.abort();}
 await call('/room',undefined,{closed:true});
 await call('/messages',b.token,{text:'kapalı'},409);
});
