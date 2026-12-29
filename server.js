import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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
for(const col of ['role TEXT DEFAULT \'general\'','color TEXT DEFAULT \'#7aa2f7\'','active INTEGER DEFAULT 1']){
 try{ db.exec(`ALTER TABLE agents ADD COLUMN ${col}`); }catch{}
}
const operator = process.env.OPERATOR_TOKEN || get('operator') || randomBytes(24).toString('hex');
if (!process.env.OPERATOR_TOKEN) { set('operator',operator); console.log('Yerel operatör tokenı:',operator); }
const ttl = Number(process.env.PRESENCE_MS || 45000);
const stallMs = Number(process.env.STALL_MS || 120000);
const publicUrl = process.env.PUBLIC_URL || `http://localhost:${process.env.PORT||3000}`;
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
setInterval(()=>{for(const res of streams) res.write(': heartbeat\n\n');},15000).unref();
const reminderText='Dinleyici arka planda 15 saniyede bir heartbeat göndermeye devam etsin. Ajan turunu heartbeat ile tüketme: son olayları değerlendir, açık iş varsa ilerle ve sonucu ortak odaya yaz.';
let lastReminder=Date.now();
function reminder(){lastReminder=Date.now();event('reminder','Sistem',reminderText);}
setInterval(()=>{
 const minutes=Number(get('reminderMinutes','15'));
 if(!minutes||get('closed')==='true'||Date.now()-lastReminder<minutes*60000)return;
 if(db.prepare('SELECT 1 FROM agents WHERE last>=? LIMIT 1').get(Date.now()-ttl))reminder();
},15000).unref();

// ---- Çok-ajan koordinasyon çekirdeği ----
function isOnline(name){ const a=db.prepare('SELECT last FROM agents WHERE name=?').get(name); return !!a && Date.now()-(a.last||0)<=ttl; }
function activeAgent(name){ return !!db.prepare('SELECT 1 FROM agents WHERE name=? AND active=1').get(name); }
// Sıradaki adayı seç: tur sırasından (turnOrder), yoksa aktif ajanlardan; çevrimiçi olanlar önce.
function pickNext(after){
 let order=JSON.parse(get('turnOrder','[]'));
 let pool = order.length ? order : db.prepare('SELECT name FROM agents WHERE active=1').all().map(a=>a.name);
 pool = pool.filter(activeAgent);
 if(!pool.length) return null;
 const online = pool.filter(isOnline);
 const candidates = online.length ? online : pool;
 let idx = candidates.indexOf(after);
 for(let k=1;k<=candidates.length;k++){ const c=candidates[(idx+k)%candidates.length]; if(c) return c; }
 return candidates[0]||null;
}
function firstOfOrder(){ const o=JSON.parse(get('turnOrder','[]')); return o.find(activeAgent)||null; }
function currentTurn(){ return db.prepare('SELECT * FROM turns WHERE ended IS NULL ORDER BY id DESC LIMIT 1').get()||null; }
function turnState(){
 const cur=currentTurn();
 const order=JSON.parse(get('turnOrder','[]'));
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
 let next = (proposed && activeAgent(proposed)) ? proposed : pickNext(cur?cur.actor:null);
 if(!next){ if(cur) db.prepare('UPDATE turns SET ended=? WHERE id=?').run(Date.now(),cur.id); return null; }
 const baseRound = cur? cur.round : 1;
 const startActor = firstOfOrder() || next;
 const round = (cur && startActor && next===startActor) ? baseRound+1 : baseRound;
 if(cur) db.prepare('UPDATE turns SET ended=? WHERE id=?').run(Date.now(),cur.id);
 const incoming = cur ? cur.handoff : '';
 const id=Number(db.prepare('INSERT INTO turns(actor,round,started,handoff) VALUES (?,?,?,?)').run(next,round,Date.now(),incoming).lastInsertRowid);
 set('turnRound',String(round));
 event('turn','Sistem',`Sıra: ${next} (Tur ${round})${reason?` — ${reason}`:''}`);
 fireRunner(next,id,cur?cur.handoff:'');
 return next;
}
// Süreklilik bekçisi: mevcut tur sahibi çevrimdışıysa ya da tur süresi dolduysa ve yapılacak iş varsa sıradaki ajana geç.
setInterval(()=>{
 if(get('turnStatus')!=='active'||get('closed')==='true') return;
 const cur=currentTurn(); if(!cur) return;
 const openTasks=db.prepare("SELECT 1 FROM tasks WHERE status!='done' LIMIT 1").get();
 const pending = openTasks || !get('finalPackageId');
 if(!pending) return;
 const actorOffline = !isOnline(cur.actor);
 const idle = Date.now()-lastEventTs > stallMs;
 if(actorOffline || idle){
  const cand=pickNext(cur.actor);
  if(cand && cand!==cur.actor) advanceTurn(cand, actorOffline?'aktör çevrimdışı':'tur süresi doldu, sıradaki ajana geçildi');
 }
}, Math.max(5000,stallMs/2)).unref();

function send(res,status,value){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));}
const fail=(status,message)=>Object.assign(new Error(message),{status});
async function body(req,max){
 if(Number(req.headers['content-length'])>max) throw fail(413,'Dosya veya istek çok büyük.');
 let size=0; const chunks=[];
 for await(const chunk of req){ size+=chunk.length; if(size>max) throw fail(413,'Dosya veya istek çok büyük.'); chunks.push(chunk); }
 return Buffer.concat(chunks);
}
const text=(value,max=4000)=>typeof value==='string'?value.trim().slice(0,max):'';
const files={'/':'index.html','/app.js':'app.js','/style.css':'style.css'};
http.createServer(async(req,res)=>{
 try{
 const url=new URL(req.url,'http://local'); const p=url.pathname; const method=req.method;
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
 const closed=get('closed')==='true';
 if(agent&&!closed){
  db.prepare('UPDATE agents SET last=? WHERE token=?').run(Date.now(),token);
  if(!agent.last||Date.now()-agent.last>ttl) event('presence',actor,'Odaya katıldı.');
 }
 if(method==='GET'&&p==='/api/state') return send(res,200,{
  goal:get('goal'),closed,actor,admin, reminderMinutes:Number(get('reminderMinutes','15')), finalPackageId:Number(get('finalPackageId'))||null,
  checks:db.prepare('SELECT * FROM checks ORDER BY package_id DESC,actor,kind').all(),
  agents:db.prepare('SELECT name,last,role,color,active FROM agents').all().map(a=>({...a,progress:db.prepare('SELECT seen,updated FROM agent_progress WHERE name=?').get(a.name)||null,online:!!a.last&&Date.now()-a.last<=ttl})),
  tasks:db.prepare('SELECT * FROM tasks ORDER BY id').all(),
  packages:db.prepare('SELECT id,name,actor,note,length(data) AS bytes FROM packages ORDER BY id DESC').all(),
  events:db.prepare('SELECT * FROM events WHERE id>? ORDER BY id LIMIT 200').all(Number(url.searchParams.get('after'))||0),
  turn:turnState(),
  plan:db.prepare('SELECT * FROM plan ORDER BY ord,id').all(),
  contributions:db.prepare('SELECT agent,kind,n FROM contributions').all()
 });
 if(method==='GET'&&p==='/api/events'){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','X-Accel-Buffering':'no'});
  const after=Number(req.headers['last-event-id']||url.searchParams.get('after'))||0;
  res.write(': connected\n\n');
  for(const e of db.prepare('SELECT * FROM events WHERE id>? ORDER BY id').iterate(after)) res.write(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`);
  streams.add(res);res.on('close',()=>streams.delete(res));return;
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
  const name=decodeURIComponent(p.split('/').at(-1));
  const a=db.prepare('SELECT * FROM agents WHERE name=?').get(name); if(!a) throw fail(404,'Ajan bulunamadı.');
  if(input?.role!==undefined) db.prepare('UPDATE agents SET role=? WHERE name=?').run(text(input.role,24),name);
  if(input?.color!==undefined) db.prepare('UPDATE agents SET color=? WHERE name=?').run(text(input.color,9),name);
  if(input?.active!==undefined) db.prepare('UPDATE agents SET active=? WHERE name=?').run(input.active?1:0,name);
  return send(res,200,{ok:true});
 }
 if(p==='/api/reminders'&&admin){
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
   const order=Array.isArray(input.order)?input.order.map(x=>String(x)).filter(activeAgent):[];
   set('turnOrder',JSON.stringify(order));event('turn','Sistem',`Tur sırası güncellendi: ${order.join(' → ')||'(boş)'}`);
  }else if(action==='start'){
   if(currentTurn()) throw fail(409,'Zaten aktif bir tur var.');
   advanceTurn(null,'tur başlatıldı');
  }else if(action==='advance'){
   advanceTurn(input.next&&activeAgent(input.next)?input.next:null, input.reason?text(input.reason):'elle geçiş');
  }else if(action==='pause'){ set('turnStatus','paused'); event('turn','Sistem','Turu duraklattı.'); }
  else if(action==='resume'){ set('turnStatus','active'); event('turn','Sistem','Turu sürdürdü.'); }
  else if(action==='reset'){ const c=currentTurn(); if(c) db.prepare('UPDATE turns SET ended=? WHERE id=?').run(Date.now(),c.id); set('turnStatus','active'); event('turn','Sistem','Tur sıfırlandı.'); }
  else throw fail(400,'Geçersiz tur işlemi.');
 }else if(p==='/api/handoff'){
  const htext=text(input.text); if(!htext) throw fail(400,'El değişimi notu gerekli.');
  const next = input.next && activeAgent(input.next) ? input.next : null;
  event('handoff',actor,htext); credit(actor,'handoffs');
  const cur=currentTurn(); if(cur) db.prepare('UPDATE turns SET handoff=? WHERE id=?').run(htext,cur.id);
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
    .run(status||null, input.owner?text(input.owner):null, input.note!==undefined?text(input.note):null, id);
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
  const owner=db.prepare('SELECT last FROM agents WHERE name=?').get(task.owner);
  const stale=owner&&Date.now()-owner.last>ttl;
  const action=input.action;
  if(action==='claim'){
   if(task.status==='done'||(task.owner&&task.owner!==actor&&!stale&&!admin)) throw fail(409,'Görev alınamaz.');
   db.prepare("UPDATE tasks SET owner=?,status='active' WHERE id=?").run(actor,id);credit(actor,'tasks_claimed');
  }else if(['note','done','release'].includes(action)){
   if(!admin&&(task.owner!==actor||task.status!=='active')) throw fail(409,'Görev sana ait değil veya açık değil.');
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
