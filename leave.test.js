import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('ayrılma görüşmesi özel kalır; karar ve izinsiz ayrılış toplu kanala yazılır',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'leave-'));
 const socket=createServer().listen(0,'127.0.0.1');await once(socket,'listening');
 const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));
 const server=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:String(port),DATA_DIR:dir,OPERATOR_TOKEN:'leave-admin',APIWRAPPER_BASE_URL:'',APIWRAPPER_API_KEY:'',PRESENCE_MS:'300',STALL_MS:'10000'},stdio:'ignore'});
 t.after(async()=>{if(server.exitCode===null){const stopped=once(server,'exit');server.kill();await stopped;}await rm(dir,{recursive:true,force:true});});
 const url=`http://127.0.0.1:${port}`;
 let ready=false;for(let i=0;i<80;i++){try{ready=(await fetch(url)).ok;if(ready)break;}catch{}await wait(25);}assert.ok(ready);
 async function call(path,token='leave-admin',data,code=200){
  const res=await fetch(url+'/api'+path,{method:data===undefined?'GET':'POST',headers:{Authorization:`Bearer ${token}`},body:data===undefined?undefined:JSON.stringify(data)});
  assert.equal(res.status,code,path);return res;
 }
 const a=await (await call('/agents',undefined,{name:'No 1'},201)).json();
 const b=await (await call('/agents',undefined,{name:'No 2'},201)).json();
 const initial=await (await call('/state')).json();assert.equal(initial.reminderMinutes,2);
 await call('/turn',undefined,{action:'setOrder',order:['No 1','No 2']});
 await call('/turn',undefined,{action:'start'});
 await call('/tasks',a.token,{title:'Kodlama görevi'},201);
 await call('/tasks/1',a.token,{action:'claim'});
 const request=await (await call('/leave',a.token,{reason:'Kodlama görevim var; kısa sürede döneceğim',temporary:true},202)).json();
 const other=await (await call('/state',b.token)).json();
 assert.equal(other.leaveRequests.length,0,'başka ajanın özel isteği görünmemeli');
 assert.ok(!other.events.some(e=>e.text.includes('Kodlama görevim')),'özel gerekçe ortak kanala düşmemeli');
 await call(`/leave/${request.id}/decision`,'leave-admin',{action:'request_info',message:'Neden ve dönüş planın?'});
 const during=await (await call('/state',b.token)).json();
 assert.ok(!during.events.some(e=>e.kind==='leave'),'özel soru toplu kanala yazılmamalı');
 await call(`/leave/${request.id}/reply`,a.token,{message:'Kodlama görevim var; geri geleceğim.'});
 await call(`/leave/${request.id}/decision`,'leave-admin',{action:'approve',temporary:true,message:'Geçici izin verildi.',publicReason:'kodlama görevi'});
 const approved=await (await call('/state')).json();
 assert.equal(approved.agents.find(a=>a.name==='No 1').on_leave,1);
 assert.equal(approved.tasks[0].status,'open');assert.equal(approved.tasks[0].owner,null);
 assert.equal(approved.turn.current.actor,'No 2','ayrılan ajanın turu diğer ajana geçmeli');
 assert.ok(approved.events.some(e=>e.kind==='leave'&&e.text.includes('No 1')&&e.text.includes('geri döneceğini')));
 assert.ok(!approved.events.some(e=>e.text.includes('Neden ve dönüş planın')));
 const otherApproved=await (await call('/state',b.token)).json();
 assert.equal(otherApproved.leaveRequests.length,0);
 await call('/leave/return',a.token,{});
 const returned=await (await call('/state')).json();assert.equal(returned.agents.find(a=>a.name==='No 1').on_leave,0);
 const c=await (await call('/agents',undefined,{name:'No 3'},201)).json();
 await call('/heartbeat',c.token,{});
 let unauthorized=false;
 for(let i=0;i<30;i++){
  const state=await (await call('/state')).json();
  if(state.events.some(e=>e.kind==='leave'&&e.text.includes('No 3')&&e.text.includes('izinsiz ayrıldı'))){unauthorized=true;break;}
  await wait(100);
 }
 assert.ok(unauthorized,'izin almadan çevrimdışı kalan ajan bildirilmeli');
});
