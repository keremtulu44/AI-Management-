const $=id=>document.getElementById(id);
let token='', cursor=0, state, busy=false;
const headers=()=>({Authorization:`Bearer ${token}`});
async function api(path,options={}){
 const res=await fetch(`/api${path}`,{...options,headers:{...headers(),...options.headers}});
 if(!res.ok) throw Error((await res.json()).error);
 return res;
}
const post=(path,data)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
function el(tag,value){const node=document.createElement(tag);node.textContent=value;return node;}
function button(label,fn){const b=el('button',label);b.type='button';b.onclick=()=>run(fn);return b;}
async function run(fn){try{await fn();await refresh();}catch(e){$('status').textContent=e.message;}}
function list(id,items,render,empty){$(id).replaceChildren(...(items.length?items.map(render):[el('li',empty)]));}
async function refresh(){
 if(!token||busy)return; busy=true; const current=token;
 try{
  const previous=state;
  const s=await (await api(`/state?after=${cursor}`)).json();if(current!==token)return;state=s;
  $('room').hidden=false;$('status').textContent=`${s.actor} · ${s.closed?'Oturum kapalı':'Oda açık'}`;
  if(!previous||previous.reminderMinutes!==s.reminderMinutes)$('minutes').value=s.reminderMinutes;
  $('goal').textContent=s.goal||'Henüz ana görev yazılmadı.';
  $('toggle').textContent=s.closed?'Oturumu yeniden aç':'Oturumu kapat';
  document.querySelectorAll('[data-admin]').forEach(n=>n.hidden=!s.admin);
  for(const id of ['message','task','upload','invite','reminders']) $(id).querySelectorAll('input,textarea,button,select').forEach(n=>n.disabled=s.closed);
  list('agents',s.agents,a=>el('li',`${a.online?'●':'○'} ${a.name} · ${a.online?'bağlı':'çevrimdışı'}${a.progress?' · Son işlenen olay: '+a.progress.seen+' ('+new Date(a.progress.updated).toLocaleTimeString('tr-TR')+')':' · İşleme bildirimi yok'}`),'Henüz ajan eklenmedi.');
  const feed=$('events'); const bottom=feed.scrollHeight-feed.scrollTop-feed.clientHeight<60;
  for(const e of s.events){const row=el('li','');row.append(el('strong',`${e.actor} · ${ {message:'Mesaj', task:'Görev', presence:'Bağlantı', reminder:'Hatırlatma', review:'İnceleme', test:'Test', delivery:'Teslim', room:'Oturum', package:'Paket'}[e.kind]}`),document.createTextNode(e.text));feed.append(row);cursor=e.id;}
  if(bottom)feed.scrollTop=feed.scrollHeight;
  list('tasks',s.tasks,t=>{
   const row=el('li',`#${t.id} ${t.title}\n${{open:'Açık',active:'Sürüyor',done:'Tamamlandı'}[t.status]}${t.owner?' · '+t.owner:''}${t.note?'\n'+t.note:''}`);
   const update=(action,note)=>post(`/tasks/${t.id}`,{action,note});
   if(!s.closed&&t.status!=='done'&&(!t.owner||s.admin||s.agents.some(a=>a.name===t.owner&&!a.online)))row.append(button('Üstlen',()=>update('claim')));
   if(!s.closed&&t.status==='active'&&(s.admin||t.owner===s.actor))row.append(button('Not yaz',async()=>{const n=prompt('İlerleme notu',t.note);if(n?.trim())await update('note',n);}),button('Tamamla',async()=>{const n=prompt('Sonuç notu',t.note);if(n?.trim())await update('done',n);}),button('Görevi bırak',()=>update('release')));
   return row;
  },'Henüz görev yok.');
  list('packages',s.packages,p=>{const row=el('li',`v${p.id} · ${p.name}${s.finalPackageId===p.id?' · NİHAİ TESLİM':''}\n${p.actor}${p.note?' — '+p.note:''}`);for(const c of s.checks.filter(c=>c.package_id===p.id)) row.append(el('div',`${c.actor} · ${c.kind==='test'?'Test':'İnceleme'}: ${c.result==='passed'?'Geçti':'Engel var'} — ${c.note}`));if(!s.closed&&p===s.packages[0]&&s.finalPackageId!==p.id)row.append(button('Nihai teslim',()=>post('/finalize',{packageId:p.id}))); row.append(button('İndir',async()=>{const blob=await (await api(`/packages/${p.id}`)).blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`v${p.id}.zip`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}));return row;},'Henüz paket yok.');
  const select=$('versions'), chosen=select.value;select.replaceChildren(new Option('Paket seç',''),...s.packages.map(p=>new Option(`v${p.id} · ${p.name}`,p.id)));if([...select.options].some(o=>o.value===chosen))select.value=chosen;
 }finally{busy=false;}
}
function form(id,fn){$(id).onsubmit=e=>{e.preventDefault();const f=e.currentTarget;const data=Object.fromEntries(new FormData(f));run(()=>fn(data,f));};}
form('login',async(d,f)=>{token=d.token.trim();state=null;cursor=0;$('room').hidden=true;$('events').replaceChildren();$('invitation').hidden=true;f.reset();});
form('goalForm',d=>post('/room',d));$('toggle').onclick=()=>run(()=>post('/room',{closed:!state.closed}));
form('message',async(d,f)=>{if(!d.result)delete d.result;await post('/messages',d);f.elements.text.value='';});
form('task',async(d,f)=>{await post('/tasks',d);f.reset();});
form('invite',async(d,f)=>{const a=await (await post('/agents',d)).json();$('invitation').value=`Oda: ${location.origin}\nKılavuz: ${location.origin}/agent-guide\nAjan: ${a.name}\nToken: ${a.token}`;$('invitation').hidden=false;f.reset();});
form('upload',async(d,f)=>{await api(`/packages?${new URLSearchParams({name:d.zip.name,note:d.note})}`,{method:'POST',body:d.zip});f.reset();});
setInterval(()=>{if(token)run(async()=>{});},2200);

form('reminders',d=>post('/reminders',{minutes:Number(d.minutes)}));
$('remindNow').onclick=()=>run(()=>post('/reminders',{sendNow:true}));
