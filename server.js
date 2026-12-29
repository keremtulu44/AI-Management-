import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { askModel as askLeaveModel } from './tools/leave-assistant.mjs';

const dir = process.env.DATA_DIR || 'data';
mkdirSync(dir,{recursive:true});
const db = new DatabaseSync(join(dir,'room.sqlite'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS agents(token TEXT PRIMARY KEY,name TEXT UNIQUE,last INTEGER);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,kind TEXT,actor TEXT,text TEXT,time INTEGER);
CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY,title TEXT,owner TEXT,status TEXT DEFAULT 'open',note TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS packages(id INTEGER PRIMARY KEY,name TEXT,actor TEXT,note TEXT,data BLOB);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);`);
const get = (k,f='')=>db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value ?? f;
const set = (k,v)=>db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(k,v);
db.exec(`CREATE TABLE IF NOT EXISTS agent_progress(name TEXT PRIMARY KEY, seen INTEGER, updated INTEGER); CREATE TABLE IF NOT EXISTS checks(package_id INTEGER, actor TEXT, kind TEXT, result TEXT, note TEXT, PRIMARY KEY(package_id,actor,kind));`);
// Yeni çok-ajan koordinasyon şeması
db.exec(`CREATE TABLE IF NOT EXISTS turns(id INTEGER PRIMARY KEY, actor TEXT, round INTEGER, started INTEGER, ended INTEGER, handoff TEXT);
CREATE TABLE IF NOT EXISTS plan(id INTEGER PRIMARY KEY, title TEXT, status TEXT DEFAULT 'open', owner TEXT, note TEXT DEFAULT '', ord INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS contributions(agent TEXT, kind TEXT, n INTEGER, PRIMARY KEY(agent,kind));`);
for(const col of ['role TEXT DEFAULT \'general\'','color TEXT DEFAULT \'#7aa2f7\'','active INTEGER DEFAULT 1','on_leave INTEGER DEFAULT 0','offline_notified INTEGER DEFAULT 0']){
 try{ db.exec(`ALTER TABLE agents ADD COLUMN ${col}`); }catch{}
}
// Ayrılma görüşmeleri özeldir; ortak events tablosuna yazılmaz.
db.exec(`CREATE TABLE IF NOT EXISTS leave_requests(id INTEGER PRIMARY KEY, agent TEXT, reason TEXT, status TEXT DEFAULT 'pending', decision TEXT DEFAULT '', message TEXT DEFAULT '', time INTEGER, response TEXT DEFAULT '', decided_by TEXT DEFAULT '', decided INTEGER, temporary INTEGER DEFAULT 1, public_reason TEXT DEFAULT '', public_notified INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS private_messages(id INTEGER PRIMARY KEY, request_id INTEGER, agent TEXT, sender TEXT, text TEXT, time INTEGER);`);
for(const col of ['response TEXT DEFAULT \'\'','decided_by TEXT DEFAULT \'\'','decided INTEGER','temporary INTEGER DEFAULT 1','public_reason TEXT DEFAULT \'\'','public_notified INTEGER DEFAULT 0']){
 try{ db.exec(`ALTER TABLE leave_requests ADD COLUMN ${col}`); }catch{}
}
const operator = process.env.OPERATOR_TOKEN || get('operator') || randomBytes(24).toString('hex');
if (!process.env.OPERATOR_TOKEN) { set('operator',operator); console.log('Yerel operatör tokenı:',operator); }
const leaveApiBase = (process.env.APIWRAPPER_BASE_URL || '').replace(/\/+$/,'');
const leaveApiKey = process.env.APIWRAPPER_API_KEY || '';
const leaveModel = process.env.APIWRAPPER_MODEL || 'fleet';
const ttl = Number(process.env.PRESENCE_MS || 45000);
const stallMs = Number(process.env.STALL_MS || 120000);
const defaultReminderMinutes = Number(process.env.REMINDER_MINUTES || 2);
// Render dış URL'yi otomatik sağlar; runner webhook'unda localhost yerine
// erişilebilir oda adresi kullan. Yerelde PUBLIC_URL veya localhost kalır.
const publicUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT||3000}`;
const streams = new Set();
let lastEventTs = Date.now();
function event(kind,actor,text){
 const time=Date.now(); lastEventTs=time;
 const id=Number(db.prepare('INSERT INTO events(kind,actor,text,time) VALUES (?,?,?,?)').run(kind,actor,text,time).lastInsertRowid);
 for(const res of streams) res.write(`id: ${id}\ndata: ${JSON.stringify({id,kind,actor,text,time})}\n\n`);
 return id;
}
function credit(agent,kind,delta=1){
 if(!agent) return;
 db.prepare('INSERT INTO contributions(agent,kind,n) VALUES (?,?,?) ON CONFLICT(agent,kind) DO UPDATE SET n=n+excluded.n').run(agent,kind,delta);
}
function privateMessage(requestId,agent,sender,message){
 const value=text(message,4000); if(!value) return;
 db.prepare('INSERT INTO private_messages(request_id,agent,sender,text,time) VALUES (?,?,?,?,?)').run(requestId,agent,sender,value,Date.now());
}
function leaveRequestsFor(actor,canReadAll){
 const rows=canReadAll?db.prepare('SELECT * FROM leave_requests ORDER BY id DESC LIMIT 50').all():db.prepare('SELECT * FROM leave_requests WHERE agent=? ORDER BY id DESC LIMIT 50').all(actor);
 return rows.map(r=>({...r,messages:db.prepare('SELECT id,sender,text,time FROM private_messages WHERE request_id=? ORDER BY id').all(r.id)}));
}
function latestLeaveRequest(agent){
 return db.prepare('SELECT * FROM leave_requests WHERE agent=? ORDER BY id DESC LIMIT 1').get(agent)||null;
}
function releaseAgentWork(agent){
 const tasks=db.prepare("SELECT id FROM tasks WHERE owner=? AND status='active'").all(agent);
 for(const task of tasks){
  db.prepare("UPDATE tasks SET owner=NULL,status='open' WHERE id=?").run(task.id);
  event('task','Sistem',`#${task.id} — ${agent} ayrıldığı için görev yeniden açıldı`);
 }
 if(tasks.length) set('finalPackageId','');
}
function approveLeave(req,input,decidedBy){
 if(!['pending','needs_info'].includes(req.status)) throw fail(409,'Bu ayrılma isteği zaten karara bağlanmış.');
 const temporary=input.temporary===undefined?!!req.temporary:input.temporary!==false;
 const latestLeaveText=req.response||req.reason||'';
 const noReturn=/(geri dönmeyeceğim|geri gelmeyeceğim|dönüş plan(ım|ı)?\s+(yok|bulunmuyor)|kalacağım|kalmak istiyorum)/i.test(latestLeaveText);
 const returnIntent=input.returnIntent===true||(!noReturn&&/geri dönecek|geri geleceğim|geri döneceğim|dönecek|döneceğim|dönüş plan/i.test(`${req.reason||''} ${req.response||''}`));
 // Özel gerekçe/yanıt varsayılan olarak ortak kanala düşmez; yalnızca açıkça
 // belirtilen kısa özet yayınlanır.
 const publicReason=text(input.publicReason,300);
 const message=text(input.message,2000)||(temporary?(returnIntent?'Geçici ayrılma izni verildi; geri döneceğini belirttin.':'Geçici ayrılma izni verildi.'):'Ayrılma izni verildi.');
 db.prepare("UPDATE leave_requests SET status='approved',decision=?,message=?,decided_by=?,decided=?,temporary=?,public_reason=?,public_notified=1 WHERE id=?")
  .run(temporary?'temporary':'permanent',message,decidedBy,Date.now(),temporary?1:0,publicReason,req.id);
 if(temporary) db.prepare('UPDATE agents SET on_leave=1,offline_notified=0 WHERE name=?').run(req.agent);
 else db.prepare('UPDATE agents SET active=0,on_leave=1,offline_notified=0 WHERE name=?').run(req.agent);
 privateMessage(req.id,req.agent,decidedBy,message);
 releaseAgentWork(req.agent);
 const summary=temporary?(returnIntent?'için izinli ayrıldı; geri döneceğini söyledi.':'için geçici ayrılma izni verildi.'):'için izinli olarak odadan ayrıldı.';
 event('leave','Sistem',`${req.agent} ${publicReason?`(${publicReason}) `:''}${summary}`);
 const cur=currentTurn(); if(cur&&cur.actor===req.agent) advanceTurn(null,`${req.agent} ayrıldı`);
}
function denyLeave(req,input,decidedBy){
 if(!['pending','needs_info'].includes(req.status)) throw fail(409,'Bu ayrılma isteği zaten karara bağlanmış.');
 const publicReason=text(input.publicReason,300);
 const message=text(input.message,2000)||'Ayrılma izni verilmedi; gerekçeni özel kanalda açıkla.';
 db.prepare("UPDATE leave_requests SET status='denied',decision='denied',message=?,decided_by=?,decided=?,public_reason=?,public_notified=1 WHERE id=?")
  .run(message,decidedBy,Date.now(),publicReason,req.id);
 privateMessage(req.id,req.agent,decidedBy,message);
 event('leave','Sistem',`${req.agent} için ayrılma izni verilmedi${publicReason?` — bildirilen sebep: ${publicReason}`:''}.`);
}
function requestLeaveInfo(req,input,decidedBy){
 if(!['pending','needs_info'].includes(req.status)) throw fail(409,'Bu ayrılma isteği zaten karara bağlanmış.');
 const message=text(input.message,2000)||'Neden ayrılmak istiyorsun? Açık işin varsa devir ve dönüş planını özel kanalda yaz.';
 db.prepare("UPDATE leave_requests SET status='needs_info',decision='info_requested',message=?,decided_by=?,decided=NULL WHERE id=?").run(message,decidedBy,req.id);
 privateMessage(req.id,req.agent,decidedBy,message);
}
let leaveAssistantBusy=false;
function leaveAssistantState(req){
 return {
  agents:db.prepare('SELECT name,last,role,color,active,on_leave FROM agents WHERE name=?').all(req.agent),
  tasks:db.prepare('SELECT * FROM tasks').all(),
  turn:turnState(),
  goal:get('goal')
 };
}
async function runLeaveAssistant(){
 if(leaveAssistantBusy||get('closed')==='true'||!leaveApiBase||!leaveApiKey)return;
 leaveAssistantBusy=true;
 try{
  const pending=db.prepare("SELECT * FROM leave_requests WHERE status='pending' ORDER BY id LIMIT 5").all();
  for(const item of pending){
   try{
    const decision=await askLeaveModel(item,leaveAssistantState(item),{baseUrl:leaveApiBase,apiKey:leaveApiKey,model:leaveModel});
    // Model yanıtı beklenirken operatör odayı kapatmış olabilir; kapalı odada
    // asistan kararı yazılmamalı.
    if(get('closed')==='true')return;
    const req=db.prepare('SELECT * FROM leave_requests WHERE id=?').get(item.id);
    if(!req||req.status!=='pending')continue;
    if(decision.action==='approve')approveLeave(req,decision,'Oda Asistanı');
    else if(decision.action==='deny')denyLeave(req,decision,'Oda Asistanı');
    else if(decision.action==='request_info')requestLeaveInfo(req,decision,'Oda Asistanı');
    else throw Error('Geçersiz asistan kararı.');
    console.log(`Oda asistanı #${req.id}: ${decision.action}`);
   }catch(error){console.error(`Oda asistanı #${item.id}:`,error.message);}
  }
 }finally{leaveAssistantBusy=false;}
}
setInterval(()=>{for(const res of streams) res.write(': heartbeat\n\n');},15000).unref();
// Aynı heartbeat mesajını tekrarlamak yerine çalışma kurallarını dönüşümlü
// hatırlat. Bu metinler genel kurallardır; özel görüşme içeriği içermez.
const reminderMessages=[
 'Operatör odada ve ortak kanalı izliyor. Odadan ayrılmadan önce mutlaka POST /api/leave ile özel izin iste: gerekçeni, açık işini, devir ve dönüş planını özel görüşmede yaz ve onay bekle. İzin almadan bağlantıyı kesme.',
 'İşe dalmadan önce ortak kanalda kendini tanıt, diğer ajanlarla sohbet edip yaklaşımı ve iş bölümünü tartışın; uzlaştığınız planı POST /api/plan ile kaydedin. Görev üstlenince ortak kanala kısa plan yaz: görev no, yaklaşım, beklenen çıktı ve soru/bağımlılık. Aynı çıktı üzerinde çalışan ajanla önce koordinasyon sağla.',
 'Ortak oda ekibin bilgi kaynağıdır: soruları sor ve gelen soruyu cevapla, engel ve kararları paylaş, aynı çıktı üzerinde çalışan ajanla önce koordinasyon sağla ve ortak planı güncel tut. Sessiz çalışmak iletişimsizliktir; sürekli durum mesajı yerine anlamlı not bırak.',
 'İlerlemeyi görevde note ile, sonucu done ile bildir; turunu bitirirken POST /api/handoff ile ne yaptığını, sırada ne olduğunu ve sıradaki ajandan ne beklediğini yaz. Başka ajanın aktif işini sessizce alma.',
 'Kararlar yöneten operatöredir; ona soracaklarını ortak kanala yaz. Bağlantın koptuysa yeniden bağlan, son olaydan devam et ve görev sahipliğini kontrol et; ani ayrılış nedenini kısa biçimde bildir.'
];
let reminderIndex=0;
let lastReminder=Date.now();
function reminder(){
 lastReminder=Date.now();
 const reminderText=reminderMessages[reminderIndex%reminderMessages.length];
 reminderIndex=(reminderIndex+1)%reminderMessages.length;
 event('reminder','Sistem',reminderText);
}
setInterval(()=>{
 const minutes=Number(get('reminderMinutes',String(defaultReminderMinutes)));
 if(!minutes||get('closed')==='true'||Date.now()-lastReminder<minutes*60000)return;
 if(db.prepare('SELECT 1 FROM agents WHERE last>=? LIMIT 1').get(Date.now()-ttl))reminder();
},15000).unref();

// ---- Çok-ajan koordinasyon çekirdeği ----
function isOnline(name){ const a=db.prepare('SELECT last FROM agents WHERE name=?').get(name); return !!a && Date.now()-(a.last||0)<=ttl; }
function activeAgent(name){ return !!db.prepare('SELECT 1 FROM agents WHERE name=? AND active=1').get(name); }
function availableAgent(name){ return !!db.prepare('SELECT 1 FROM agents WHERE name=? AND active=1 AND on_leave=0').get(name); }
function requestedNext(input){
 const value=input.next;
 if(value===undefined||value===null||value==='') return null;
 if(typeof value!=='string') throw fail(400,'Geçerli bir sonraki ajan gerekli.');
 const name=text(value,50);
 if(!availableAgent(name)) throw fail(400,'Geçerli bir sonraki ajan gerekli.');
 return name;
}
function turnPool(){
 const order=[...new Set(JSON.parse(get('turnOrder','[]')))];
 return order.length?order:db.prepare('SELECT name FROM agents WHERE active=1 AND on_leave=0').all().map(a=>a.name);
}
function availableInPool(name){ return !!name&&turnPool().includes(name)&&availableAgent(name); }
function firstAvailable(){ return turnPool().find(availableAgent)||null; }
// Sıradaki adayı seç: tur sırasından (turnOrder), yoksa aktif ajanlardan; çevrimiçi olanlar önce.
function pickNext(after){
 let pool=turnPool().filter(availableAgent);
 if(!pool.length) return null;
 const online = pool.filter(isOnline);
 const candidates = online.length ? online : pool;
 let idx = candidates.indexOf(after);
 for(let k=1;k<=candidates.length;k++){ const c=candidates[(idx+k)%candidates.length]; if(c) return c; }
 return candidates[0]||null;
}
function currentTurn(){ return db.prepare('SELECT * FROM turns WHERE ended IS NULL ORDER BY id DESC LIMIT 1').get()||null; }
function turnState(){
 const cur=currentTurn();
 const order=[...new Set(JSON.parse(get('turnOrder','[]')))];
 const round=Number(get('turnRound','1'));
 const status=get('turnStatus','active');
 const suggested = cur ? pickNext(cur.actor) : pickNext(null);
 return { current: cur?{id:cur.id,actor:cur.actor,round:cur.round,started:cur.started,handoff:cur.handoff}:null, order, round, status, suggestedNext: suggested };
}
// RUNNER_URL yapılandırılmışsa sıradaki ajanı harici çalıştırıcıya bildir (opsiyonel, zarif düşüş).
function fireRunner(actor, turnId, handoff){
 const url=process.env.RUNNER_URL; if(!url) return;
 const payload={ event:'turn', turnId, actor, round:Number(get('turnRound','1')), room:publicUrl, goal:get('goal'), handoff,
  plan:db.prepare('SELECT * FROM plan ORDER BY ord,id').all(),
  openTasks:db.prepare("SELECT * FROM tasks WHERE status!='done' ORDER BY id").all(),
  recentEvents:db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 20').all().reverse() };
 const headers={'Content-Type':'application/json'};
 if(process.env.RUNNER_SECRET) headers['X-Runner-Secret']=process.env.RUNNER_SECRET;
 if(process.env.RUNNER_INCLUDE_TOKEN==='1'){ const t=db.prepare('SELECT token FROM agents WHERE name=?').get(actor); if(t) payload.token=t; }
 fetch(url,{method:'POST',headers,body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)}).catch(e=>console.error('Runner webhook:',e.message));
}
// Turu ilerlet: önerilen adayı ya da tur sırasındaki bir sonrakini seç, mevcut turu kapat, yenisini aç.
function advanceTurn(proposed, reason){
 const cur=currentTurn();
 let next = (proposed && availableAgent(proposed)) ? proposed : pickNext(cur?cur.actor:null);
 if(!next){
  if(cur) db.prepare('UPDATE turns SET ended=? WHERE id=?').run(Date.now(),cur.id);
  set('turnCycleStart','');set('turnRound','1');
  if(cur) event('turn','Sistem','Tur sona erdi: uygun ajan yok.');
  return null;
 }
 const baseRound = cur? cur.round : 1;
 // Tur sırası boşsa da tam bir döngüyü belirlemek gerekir. turnCycleStart,
 // yeni tur başlatılırken korunur; başlangıç ajanı sıralamadan çıkmışsa yeni
 // kullanılabilir başlangıç seçilir. Eski kayıtlar için turun ilk ajanından
 // zarif düşüş yapılır.
 const savedStart=get('turnCycleStart');
 const historicalStart=cur?db.prepare('SELECT actor FROM turns WHERE round=? ORDER BY id ASC LIMIT 1').get(cur.round)?.actor:null;
 let startActor=next;
 if(cur){
  if(availableInPool(savedStart)) startActor=savedStart;
  else if(!savedStart&&availableInPool(historicalStart)) startActor=historicalStart;
  else startActor=firstAvailable()||next;
 }
 const wraps = !!(cur && startActor && next===startActor && availableInPool(startActor));
 const round = wraps ? baseRound+1 : baseRound;
 const cycleStart = !cur||wraps ? next : startActor;
 if(cur) db.prepare('UPDATE turns SET ended=? WHERE id=?').run(Date.now(),cur.id);
 const incoming = cur ? cur.handoff : '';
 const id=Number(db.prepare('INSERT INTO turns(actor,round,started,handoff) VALUES (?,?,?,?)').run(next,round,Date.now(),incoming).lastInsertRowid);
 set('turnRound',String(round));set('turnCycleStart',cycleStart);
 event('turn','Sistem',`Sıra: ${next} (Tur ${round})${reason?` — ${reason}`:''}`);
 fireRunner(next,id,cur?cur.handoff:'');
 return next;
}
function hasPendingWork(){
 // Final işaretli oda tamamlanmış sayılır; aksi halde boş bir odada sonsuz
 // tur üretmek yerine gerçek bir iş (görev, plan, hedef veya paket) arar.
 if(get('finalPackageId')) return false;
 return !!(
  db.prepare("SELECT 1 FROM tasks WHERE status!='done' LIMIT 1").get() ||
  db.prepare("SELECT 1 FROM plan WHERE status!='done' LIMIT 1").get() ||
  get('goal') ||
  db.prepare('SELECT 1 FROM packages LIMIT 1').get()
 );
}
// Süreklilik bekçisi: mevcut tur sahibi çevrimdışıysa ya da tur süresi dolduysa ve yapılacak iş varsa sıradaki ajana geç.
setInterval(()=>{
 if(get('turnStatus','active')!=='active'||get('closed')==='true') return;
 const cur=currentTurn(); if(!cur) return;
 if(!hasPendingWork()) return;
 const actorOffline = !isOnline(cur.actor);
 const idle = Date.now()-lastEventTs > stallMs;
 if(actorOffline || idle){
  const cand=pickNext(cur.actor);
  if(cand && cand!==cur.actor) advanceTurn(cand, actorOffline?'aktör çevrimdışı':'tur süresi doldu, sıradaki ajana geçildi');
 }
}, Math.max(5000,stallMs/2)).unref();
// İzin almadan çevrimdışı kalan ajanı toplu kanala bildir; özel görüşme buraya düşmez.
const serverStarted=Date.now();
setInterval(()=>{
 if(get('closed')==='true'||Date.now()-serverStarted<ttl) return;
 const now=Date.now();
 const rows=db.prepare('SELECT name,last,offline_notified FROM agents WHERE active=1 AND on_leave=0').all();
 for(const a of rows){
  if(!a.last||a.offline_notified||now-a.last<=ttl) continue;
  db.prepare('UPDATE agents SET offline_notified=1 WHERE name=?').run(a.name);
  const req=latestLeaveRequest(a.name);
  // reason/response alanları özel görüşmedir. Çevrimdışı bildiriminde ancak
  // daha önce açıkça yayınlanmış public_reason kullanılabilir.
  const reason=req&&req.status!=='approved'&&req.public_notified?text(req.public_reason,300):'';
  event('leave','Sistem',`${a.name} izinsiz ayrıldı${reason?` — bildirilen sebep: ${reason}`:' — nedeni bilinmiyor'}.`);
 }
},Math.max(1000,Math.min(ttl,15000))).unref();

function send(res,status,value){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));}
const fail=(status,message)=>Object.assign(new Error(message),{status});
async function body(req,max){
 if(Number(req.headers['content-length'])>max) throw fail(413,'Dosya veya istek çok büyük.');
 let size=0; const chunks=[];
 for await(const chunk of req){ size+=chunk.length; if(size>max) throw fail(413,'Dosya veya istek çok büyük.'); chunks.push(chunk); }
 return Buffer.concat(chunks);
}
const text=(value,max=4000)=>typeof value==='string'?value.trim().slice(0,max):'';
const workWritePath=p=>p==='/api/messages'||p==='/api/packages'||p==='/api/plan'||p==='/api/tasks'||p==='/api/finalize'||p==='/api/handoff'||/^\/api\/tasks\/\d+$/.test(p);
const files={'/':'index.html','/app.js':'app.js','/style.css':'style.css'};
http.createServer(async(req,res)=>{
 try{
 let url;try{url=new URL(req.url,'http://local');}catch{throw fail(400,'Geçersiz istek adresi.');}
 const p=url.pathname; const method=req.method;
 if(method==='GET'&&files[p]){res.writeHead(200,{'Content-Type':({'/':'text/html','/app.js':'text/javascript','/style.css':'text/css'})[p]+'; charset=utf-8','X-Content-Type-Options':'nosniff'});return res.end(readFileSync(new URL(`./public/${files[p]}`,import.meta.url)));}
 if(method==='GET'&&p==='/agent-guide'){
  res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','X-Content-Type-Options':'nosniff'});
  return res.end(readFileSync(new URL('./AGENT.md',import.meta.url)));
 }
 const token=(req.headers.authorization||'').replace(/^Bearer /,'');
 const admin=token===operator;
 const agent=admin?null:db.prepare('SELECT * FROM agents WHERE token=?').get(token);
 if(!admin&&!agent) throw fail(401,'Geçerli token gerekli.');
 const actor=admin?'Operatör':agent.name;
 const canReadAll=admin;
 const closed=get('closed')==='true';
 // Pasif veya izinli ajanın tokenı state/events/indirme için kalabilir; ancak
 // ortak çalışma yazıları ve görev işlemleri bu durumda kapatılır.
 if(agent&&(!agent.active||agent.on_leave)&&method==='POST'&&workWritePath(p)) throw fail(409,'Pasif veya izinli ajan çalışma işlemi yapamaz.');
 // SSE uzun süre açık kalabilir; varlığı yenilemek için heartbeat kullanılır.
 // Aksi halde yalnızca akışı açmak ajanı sonsuz çevrimiçi gösterir.
 if(agent&&!closed&&!(method==='GET'&&p==='/api/events')){
  db.prepare('UPDATE agents SET last=?,offline_notified=0 WHERE token=?').run(Date.now(),token);
  if(!agent.last||Date.now()-agent.last>ttl) event('presence',actor,'Odaya katıldı. Kurallar: operatör odada ve ortak kanalı izliyor; işe dalmadan önce kendini tanıt, diğer ajanlarla sohbet edip birlikte ortak plan kurun; ayrılmadan önce POST /api/leave ile izin al.');
 }
 if(method==='GET'&&p==='/api/state') return send(res,200,{
  goal:get('goal'),closed,actor,admin,reminderMinutes:Number(get('reminderMinutes',String(defaultReminderMinutes))), finalPackageId:Number(get('finalPackageId'))||null,
  checks:db.prepare('SELECT * FROM checks ORDER BY package_id DESC,actor,kind').all(),
  agents:db.prepare('SELECT name,last,role,color,active,on_leave FROM agents').all().map(a=>({...a,progress:db.prepare('SELECT seen,updated FROM agent_progress WHERE name=?').get(a.name)||null,online:!!a.last&&Date.now()-a.last<=ttl})),
  tasks:db.prepare('SELECT * FROM tasks ORDER BY id').all(),
  packages:db.prepare('SELECT id,name,actor,note,length(data) AS bytes FROM packages ORDER BY id DESC').all(),
  events:db.prepare('SELECT * FROM events WHERE id>? ORDER BY id LIMIT 200').all(Number(url.searchParams.get('after'))||0),
  turn:turnState(),
  plan:db.prepare('SELECT * FROM plan ORDER BY ord,id').all(),
  contributions:db.prepare('SELECT agent,kind,n FROM contributions').all(),
  // Özel görüşmeler yalnızca sahibine ve operatör/asistan yetkisine açıktır.
  leaveRequests:leaveRequestsFor(actor,canReadAll)
 });
 if(method==='GET'&&p==='/api/events'){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','X-Accel-Buffering':'no'});
  const after=Number(req.headers['last-event-id']||url.searchParams.get('after'))||0;
  res.write(': connected\n\n');
  for(const e of db.prepare('SELECT * FROM events WHERE id>? ORDER BY id').iterate(after)) res.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`);
  streams.add(res);res.on('close',()=>streams.delete(res));return;
 }
 if(method==='GET'&&p==='/api/leave'){
  const requests=leaveRequestsFor(actor,canReadAll);
  const id=Number(url.searchParams.get('requestId'))||0;
  if(id){const request=requests.find(r=>r.id===id);if(!request)throw fail(404,'Özel görüşme bulunamadı.');return send(res,200,{request});}
  return send(res,200,{requests});
 }
 const pkg=p.match(/^\/api\/packages\/(\d+)$/);
 if(method==='GET'&&pkg){
  const row=db.prepare('SELECT * FROM packages WHERE id=?').get(Number(pkg[1])); if(!row) throw fail(404,'Paket bulunamadı.');
  res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':`attachment; filename="paket-v${row.id}.zip"`,'X-Content-Type-Options':'nosniff'});return res.end(row.data);
 }
 if(method!=='POST') throw fail(404,'Uç nokta bulunamadı.');
 if(closed&&!(admin&&p==='/api/room')) throw fail(409,'Oturum kapalı.');
 if(p==='/api/packages'){
  const data=await body(req,20*1024*1024);
  if(data.length<22||!['504b0304','504b0506'].includes(data.subarray(0,4).toString('hex'))) throw fail(400,'ZIP biçiminde yükleyin.');
  if(get('closed')==='true') throw fail(409,'Oturum kapalı.');
  const name=text(url.searchParams.get('name'),120)||'teslim.zip',note=text(url.searchParams.get('note'));
  const id=Number(db.prepare('INSERT INTO packages(name,actor,note,data) VALUES (?,?,?,?)').run(name,actor,note,data).lastInsertRowid);
  set('finalPackageId',''); credit(actor,'packages');
  event('package',actor,`v${id}: ${name}${note?' — '+note:''}`);return send(res,201,{id});
 }
 const raw=await body(req,32768); let input;
 try{input=raw.length?JSON.parse(raw):{};}catch{throw fail(400,'Geçersiz JSON.');}
 if(!input||typeof input!=='object'||Array.isArray(input)) throw fail(400,'JSON nesnesi gerekli.');
 if(get('closed')==='true'&&!(admin&&p==='/api/room')) throw fail(409,'Oturum kapalı.');
 const updateAgent=/^\/api\/agents\/[^/]+$/.test(p);
 if(p==='/api/agents'&&admin){
  const name=text(input?.name||url.searchParams.get('name'),50);if(!name||name.toLowerCase()==='operatör') throw fail(400,'Başka bir ajan adı girin.');
  if(db.prepare('SELECT 1 FROM agents WHERE name=?').get(name)) throw fail(409,'Bu ad zaten kullanılıyor.');
  const key=randomBytes(24).toString('hex');
  const role=typeof (input?.role)==='string'?text(input.role,24):'general';
  const color=typeof (input?.color)==='string'?text(input.color,9):'#7aa2f7';
  db.prepare('INSERT INTO agents(token,name,role,color,active) VALUES (?,?,?,?,1)').run(key,name,role,color);
  return send(res,201,{name,token:key,role});
 }else if(updateAgent&&admin){
  let name;try{name=decodeURIComponent(p.split('/').at(-1));}catch{throw fail(400,'Geçersiz ajan adı.');}
  const a=db.prepare('SELECT * FROM agents WHERE name=?').get(name); if(!a) throw fail(404,'Ajan bulunamadı.');
  if(input?.role!==undefined) db.prepare('UPDATE agents SET role=? WHERE name=?').run(text(input.role,24),name);
  if(input?.color!==undefined) db.prepare('UPDATE agents SET color=? WHERE name=?').run(text(input.color,9),name);
  if(input?.active!==undefined) db.prepare('UPDATE agents SET active=? WHERE name=?').run(input.active?1:0,name);
  if(input?.onLeave!==undefined){
   if(input.onLeave) db.prepare('UPDATE agents SET on_leave=1,offline_notified=0 WHERE name=?').run(name);
   else{
    // Operatör dönüşü ajanın heartbeat'ı değildir. Eski çevrimdışı zaman
    // damgası yüzünden yanlış "izinsiz ayrıldı" üretmemek için offline
    // ajanda bildirimi bastır; gerçek heartbeat yeniden etkinleştirir.
    const online=isOnline(name);
    db.prepare('UPDATE agents SET active=1,on_leave=0,offline_notified=? WHERE name=?').run(online?0:1,name);
    event('leave','Sistem',`${name} odaya geri döndü.`);
   }
  }
  return send(res,200,{ok:true});
 }
 const leaveDecision=p.match(/^\/api\/leave\/(\d+)\/decision$/);
 const leaveReply=p.match(/^\/api\/leave\/(\d+)\/reply$/);
 if(p==='/api/leave'&&agent){
  if(agent.on_leave) throw fail(409,'Zaten ayrı durumdasın; önce odaya dön.');
  if(!agent.active) throw fail(409,'Pasif ajan ayrılma isteği açamaz; operatörden aktif etme iste.');
  const existing=db.prepare("SELECT * FROM leave_requests WHERE agent=? AND status IN ('pending','needs_info') ORDER BY id DESC LIMIT 1").get(actor);
  const reason=text(input.reason??input.text,2000);
  if(existing){
   if(!reason) throw fail(400,'Özel mesaj boş.');
   db.prepare("UPDATE leave_requests SET response=?,status='pending',message='',decision='',decided=NULL WHERE id=?").run(reason,existing.id);
   privateMessage(existing.id,actor,actor,reason);
   return send(res,200,{id:existing.id,status:'pending'});
  }
  const temporary=input.temporary!==false;
  const id=Number(db.prepare('INSERT INTO leave_requests(agent,reason,temporary) VALUES (?,?,?)').run(actor,reason,temporary?1:0).lastInsertRowid);
  privateMessage(id,actor,actor,reason||'Odadan ayrılmak istiyorum.');
  return send(res,202,{id,status:'pending'});
 }else if(p==='/api/leave/return'&&agent){
  if(!agent.on_leave) throw fail(409,'Ayrı durumunda değilsin.');
  const lastLeave=latestLeaveRequest(actor);
  // Kalıcı izin ajanın tek başına geri dönmesiyle iptal edilemez; pasif ajan
  // da operatörün aktif etme kararını bekler.
  if(!agent.active||(lastLeave?.status==='approved'&&!lastLeave.temporary)) throw fail(409,'Kalıcı ayrılışta dönüş operatör onayı gerektirir.');
  db.prepare('UPDATE agents SET active=1,on_leave=0,offline_notified=0 WHERE name=?').run(actor);
  event('leave','Sistem',`${actor} odaya geri döndü.`);
 }else if(leaveReply&&agent){
  const req=db.prepare('SELECT * FROM leave_requests WHERE id=?').get(Number(leaveReply[1]));if(!req)throw fail(404,'Özel görüşme bulunamadı.');
  if(req.agent!==actor)throw fail(403,'Bu özel görüşme sana ait değil.');
  if(!['pending','needs_info'].includes(req.status))throw fail(409,'Bu görüşme kapalı.');
  const reply=text(input.message??input.reason,2000);if(!reply)throw fail(400,'Özel mesaj boş.');
  db.prepare("UPDATE leave_requests SET response=?,status='pending',message='',decision='',decided=NULL WHERE id=?").run(reply,req.id);
  privateMessage(req.id,actor,actor,reply);
  return send(res,200,{ok:true});
 }else if(leaveDecision&&admin){
  const req=db.prepare('SELECT * FROM leave_requests WHERE id=?').get(Number(leaveDecision[1]));if(!req)throw fail(404,'Özel görüşme bulunamadı.');
  if(input.action==='approve')approveLeave(req,input,actor);
  else if(input.action==='deny')denyLeave(req,input,actor);
  else if(input.action==='request_info')requestLeaveInfo(req,input,actor);
  else throw fail(400,'Geçersiz ayrılma kararı.');
  return send(res,200,{ok:true});
 }else if(p==='/api/reminders'&&admin){
  if(input.sendNow===true){reminder();}
  else{
   const n=input.minutes;
   if(!Number.isInteger(n)||n<0||n>120)throw fail(400,'Aralık 0–120 dakika olmalı; 0 kapatır.');
   set('reminderMinutes',String(n));lastReminder=Date.now();
  }
 }else if(p==='/api/room'&&admin){
  if(typeof input.goal==='string'){set('goal',text(input.goal));set('finalPackageId','');event('room',actor,'Ana görev güncellendi.');}
  if(typeof input.closed==='boolean'){set('closed',String(input.closed));event('room',actor,input.closed?'Oturumu kapattı.':'Oturumu yeniden açtı.');}
 }else if(p==='/api/turn'&&admin){
  const action=input.action;
  if(action==='setOrder'){
   // Mükerrer ajan, pickNext'in aynı ajanı ardışık seçmesine neden olur;
   // geçerli sırayı koruyup mükerrerleri kaldır.
   const order=Array.isArray(input.order)?[...new Set(input.order.map(x=>typeof x==='string'?text(x,50):'').filter(activeAgent))]:[];
   set('turnOrder',JSON.stringify(order));
   if(!currentTurn()){set('turnCycleStart','');set('turnRound','1');}
   event('turn','Sistem',`Tur sırası güncellendi: ${order.join(' → ')||'(boş)'}`);
  }else if(action==='start'){
   if(currentTurn()) throw fail(409,'Zaten aktif bir tur var.');
   if(!pickNext(null)) throw fail(409,'Başlatılacak uygun ajan yok.');
   set('turnStatus','active');
   advanceTurn(null,'tur başlatıldı');
  }else if(action==='advance'){
   advanceTurn(requestedNext(input), input.reason?text(input.reason):'elle geçiş');
  }else if(action==='pause'){ set('turnStatus','paused'); event('turn','Sistem','Turu duraklattı.'); }
  else if(action==='resume'){ set('turnStatus','active'); event('turn','Sistem','Turu sürdürdü.'); }
  else if(action==='reset'){ const c=currentTurn(); if(c) db.prepare('UPDATE turns SET ended=? WHERE id=?').run(Date.now(),c.id); set('turnStatus','active');set('turnRound','1');set('turnCycleStart',''); event('turn','Sistem','Tur sıfırlandı.'); }
  else throw fail(400,'Geçersiz tur işlemi.');
 }else if(p==='/api/handoff'){
  const htext=text(input.text); if(!htext) throw fail(400,'El değişimi notu gerekli.');
  const cur=currentTurn();
  if(!cur) throw fail(409,'Aktif tur yok; önce operatör tur başlatmalı.');
  if(!admin&&cur.actor!==actor) throw fail(409,'El değiştirme hakkı mevcut tur sahibinde.');
  const next = requestedNext(input);
  event('handoff',actor,htext); credit(actor,'handoffs');
  db.prepare('UPDATE turns SET handoff=? WHERE id=?').run(htext,cur.id);
  advanceTurn(next,'el değişimi');
 }else if(p==='/api/plan'){
  const action=input.action;
  if(action==='add'){
   const title=text(input.title,200); if(!title) throw fail(400,'Başlık gerekli.');
   const ord=Number(db.prepare('SELECT COALESCE(MAX(ord),0)+1 AS m FROM plan').get().m||0);
   const id=Number(db.prepare('INSERT INTO plan(title,ord) VALUES (?,?)').run(title,ord).lastInsertRowid);
   event('plan','Sistem',`Plan maddesi eklendi: ${title}`); return send(res,201,{id});
  }else if(action==='update'){
   const id=Number(input.id); if(!db.prepare('SELECT 1 FROM plan WHERE id=?').get(id)) throw fail(404,'Plan maddesi yok.');
   const status=input.status; if(status&&!['open','active','done','blocked'].includes(status)) throw fail(400,'Geçersiz durum.');
   if(input.owner&&!db.prepare('SELECT 1 FROM agents WHERE name=?').get(input.owner)) throw fail(400,'Böyle bir ajan yok.');
   db.prepare('UPDATE plan SET status=COALESCE(?,status), owner=COALESCE(?,owner), note=COALESCE(?,note) WHERE id=?')
    .run(status||null, input.owner!==undefined?text(input.owner):null, input.note!==undefined?text(input.note):null, id);
   event('plan','Sistem',`Plan güncellendi: #${id}`);
  }else if(action==='remove'){
   const id=Number(input.id); if(!db.prepare('SELECT 1 FROM plan WHERE id=?').get(id)) throw fail(404,'Plan maddesi yok.');
   db.prepare('DELETE FROM plan WHERE id=?').run(id); event('plan','Sistem',`Plan maddesi silindi: #${id}`);
  }else throw fail(400,'Geçersiz plan işlemi.');
 }else if(p==='/api/finalize'){
  const id=Number(input.packageId)||0;
  if(!id||db.prepare('SELECT max(id) AS id FROM packages').get().id!==id) throw fail(409,'Yalnızca son paket teslim edilebilir.');
  if(db.prepare("SELECT 1 FROM tasks WHERE status!='done' LIMIT 1").get()) throw fail(409,'Önce açık görevleri tamamlayın.');
  const checks=db.prepare('SELECT kind,result FROM checks WHERE package_id=?').all(id);
  if(checks.some(c=>c.result==='blocked')||!['test','review'].every(k=>checks.some(c=>c.kind===k&&c.result==='passed'))) throw fail(409,'Son paket için geçen test ve inceleme kaydı gerekli; engeller açık kalamaz.');
  set('finalPackageId',String(id));event('delivery',actor,`v${id} nihai teslim olarak işaretlendi.`);
 }else if(p==='/api/ack'&&agent){
  const id=input.eventId;
  if(!Number.isSafeInteger(id)||id<0||(id!==0&&!db.prepare('SELECT 1 FROM events WHERE id=?').get(id))) throw fail(400,'Geçerli olay kimliği gerekli.');
  db.prepare('INSERT INTO agent_progress VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET seen=max(seen,excluded.seen), updated=excluded.updated').run(actor,id,Date.now());
 }else if(p==='/api/heartbeat'){
  // Kimlik doğrulama yukarıda varlığı yeniler.
 }else if(p==='/api/messages'){
  const msg=text(input.text);if(!msg) throw fail(400,'Mesaj boş.');
  const kind=['review','test','delivery','handoff'].includes(input.kind)?input.kind:'message';
  if(kind!=='message'&&!db.prepare('SELECT 1 FROM packages WHERE id=?').get(Number(input.packageId)||0)) throw fail(400,'Paket sürümü gerekli.');
  if(input.result!==undefined){
   if(!['test','review'].includes(kind)||!['passed','blocked'].includes(input.result)) throw fail(400,'Geçersiz doğrulama sonucu.');
   if(input.result==='blocked'&&Number(get('finalPackageId'))===Number(input.packageId)) set('finalPackageId','');
   db.prepare('INSERT OR REPLACE INTO checks VALUES (?,?,?,?,?)').run(Number(input.packageId),actor,kind,input.result,msg);
  }
  event(kind,actor,kind==='message'?msg:`v${Number(input.packageId)} — ${msg}`);
  if(kind==='message')credit(actor,'messages'); else if(kind==='test')credit(actor,'tests'); else if(kind==='review')credit(actor,'reviews'); else if(kind==='delivery')credit(actor,'deliveries');
 }else if(p==='/api/tasks'){
  const title=text(input.title,250);if(!title) throw fail(400,'Görev başlığı gerekli.');
  const id=Number(db.prepare('INSERT INTO tasks(title) VALUES (?)').run(title).lastInsertRowid);set('finalPackageId','');event('task',actor,`#${id} açıldı: ${title}`);return send(res,201,{id});
 }else if(/^\/api\/tasks\/\d+$/.test(p)){
  const id=Number(p.split('/').at(-1));const task=db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  if(!task) throw fail(404,'Görev bulunamadı.');
  const owner=db.prepare('SELECT last,active,on_leave FROM agents WHERE name=?').get(task.owner);
  // Yalnızca ajan sahibinin pasif/izinli/çevrimdışı olması devralma nedenidir.
  // Operatör "Operatör" adıyla bir ajan kaydı tutmaz; bu görev ajanlarca
  // sessizce devralınmamalı. Sahipsiz görev ise zaten herkesin üstlenebildiği
  // açık görevdir.
  const stale=!!owner&&(!owner.active||owner.on_leave||!owner.last||Date.now()-owner.last>ttl);
  const action=input.action;
  if(action==='claim'){
   if(agent&&agent.on_leave) throw fail(409,'Ayrı durumdayken görev alamazsın.');
   if(task.status==='done'||(task.owner&&task.owner!==actor&&!stale&&!admin)) throw fail(409,'Görev alınamaz.');
   db.prepare("UPDATE tasks SET owner=?,status='active' WHERE id=?").run(actor,id);credit(actor,'tasks_claimed');
  }else if(['note','done','release'].includes(action)){
   if(!admin&&(task.owner!==actor||task.status!=='active')) throw fail(409,'Görev sana ait değil veya açık değil.');
   if(action==='done'&&task.status!=='active') throw fail(409,'Yalnızca aktif görev tamamlanabilir.');
   const note=text(input.note)||task.note;
   if(action==='done'&&!note) throw fail(400,'Sonuç notu gerekli.');
   if(action==='done')credit(actor,'tasks_done');
   db.prepare('UPDATE tasks SET owner=?,status=?,note=? WHERE id=?').run(action==='release'?null:task.owner,action==='done'?'done':action==='release'?'open':task.status,note,id);
  }else throw fail(400,'Geçersiz görev işlemi.');
  if(action==='release')set('finalPackageId','');
  event('task',actor,`#${id} — ${ {claim:'üstlenildi',done:'tamamlandı',release:'yeniden açıldı',note:'not güncellendi'}[action]}`);
 }else throw fail(404,'Uç nokta bulunamadı.');
 send(res,200,{ok:true});
 }catch(e){if(!e.status)console.error(e);if(!res.headersSent)send(res,e.status||500,{error:e.status?e.message:'Sunucu hatası.'});else res.end();}
}).listen(Number(process.env.PORT||3000),'0.0.0.0');

// ApiWrapper yalnızca web servisi içinde yapılandırılırsa ayrılma asistanı otomatik çalışır.
if(leaveApiBase&&leaveApiKey){
 const leaveTimer=setInterval(()=>{runLeaveAssistant().catch(error=>console.error('Oda asistanı:',error.message));},5000);
 leaveTimer.unref();
 setTimeout(()=>{runLeaveAssistant().catch(error=>console.error('Oda asistanı:',error.message));},0).unref();
}
