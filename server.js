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
const operator = process.env.OPERATOR_TOKEN || get('operator') || randomBytes(24).toString('hex');
if (!process.env.OPERATOR_TOKEN) { set('operator',operator); console.log('Yerel operatör tokenı:',operator); }
const ttl = Number(process.env.PRESENCE_MS || 45000);
const streams = new Set();
function event(kind,actor,text){
 const time=Date.now();
 const id=Number(db.prepare('INSERT INTO events(kind,actor,text,time) VALUES (?,?,?,?)').run(kind,actor,text,time).lastInsertRowid);
 for(const res of streams) res.write(`id: ${id}\ndata: ${JSON.stringify({id,kind,actor,text,time})}\n\n`);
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
  agents:db.prepare('SELECT name,last FROM agents').all().map(a=>({...a,progress:db.prepare('SELECT seen,updated FROM agent_progress WHERE name=?').get(a.name)||null,online:!!a.last&&Date.now()-a.last<=ttl})),
  tasks:db.prepare('SELECT * FROM tasks ORDER BY id').all(),
  packages:db.prepare('SELECT id,name,actor,note,length(data) AS bytes FROM packages ORDER BY id DESC').all(),
  events:db.prepare('SELECT * FROM events WHERE id>? ORDER BY id LIMIT 200').all(Number(url.searchParams.get('after'))||0)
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
  set('finalPackageId','');
  event('package',actor,`v${id}: ${name}${note?' — '+note:''}`);return send(res,201,{id});
 }
 const raw=await body(req,32768); let input;
 try{input=raw.length?JSON.parse(raw):{};}catch{throw fail(400,'Geçersiz JSON.');}
 if(!input||typeof input!=='object'||Array.isArray(input)) throw fail(400,'JSON nesnesi gerekli.');
 if(get('closed')==='true'&&!(admin&&p==='/api/room')) throw fail(409,'Oturum kapalı.');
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
 }else if(p==='/api/agents'&&admin){
  const name=text(input.name,50);if(!name||name.toLowerCase()==='operatör') throw fail(400,'Başka bir ajan adı girin.');
  if(db.prepare('SELECT 1 FROM agents WHERE name=?').get(name)) throw fail(409,'Bu ad zaten kullanılıyor.');
  const key=randomBytes(24).toString('hex');db.prepare('INSERT INTO agents VALUES (?,?,0)').run(key,name);return send(res,201,{name,token:key});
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
  // Authentication above refreshes presence.
 }else if(p==='/api/messages'){
  const msg=text(input.text);if(!msg) throw fail(400,'Mesaj boş.');
  const kind=['review','test','delivery'].includes(input.kind)?input.kind:'message';
  if(kind!=='message'&&!db.prepare('SELECT 1 FROM packages WHERE id=?').get(Number(input.packageId)||0)) throw fail(400,'Paket sürümü gerekli.');
  if(input.result!==undefined){
   if(!['test','review'].includes(kind)||!['passed','blocked'].includes(input.result)) throw fail(400,'Geçersiz doğrulama sonucu.');
   if(input.result==='blocked'&&Number(get('finalPackageId'))===Number(input.packageId)) set('finalPackageId','');
   db.prepare('INSERT OR REPLACE INTO checks VALUES (?,?,?,?,?)').run(Number(input.packageId),actor,kind,input.result,msg);
  }
  event(kind,actor,kind==='message'?msg:`v${Number(input.packageId)} — ${msg}`);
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
   db.prepare("UPDATE tasks SET owner=?,status='active' WHERE id=?").run(actor,id);
  }else if(['note','done','release'].includes(action)){
   if(!admin&&(task.owner!==actor||task.status!=='active')) throw fail(409,'Görev sana ait değil veya açık değil.');
   const note=text(input.note)||task.note;
   if(action==='done'&&!note) throw fail(400,'Sonuç notu gerekli.');
   db.prepare('UPDATE tasks SET owner=?,status=?,note=? WHERE id=?').run(action==='release'?null:task.owner,action==='done'?'done':action==='release'?'open':task.status,note,id);
  }else throw fail(400,'Geçersiz görev işlemi.');
  if(action==='release')set('finalPackageId','');
  event('task',actor,`#${id} — ${ {claim:'üstlenildi',done:'tamamlandı',release:'yeniden açıldı',note:'not güncellendi'}[action]}`);
 }else throw fail(404,'Uç nokta bulunamadı.');
 send(res,200,{ok:true});
 }catch(e){if(!e.status)console.error(e);if(!res.headersSent)send(res,e.status||500,{error:e.status?e.message:'Sunucu hatası.'});else res.end();}
}).listen(Number(process.env.PORT||3000),'0.0.0.0');
