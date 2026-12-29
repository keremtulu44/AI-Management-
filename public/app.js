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
const KIND={message:'Mesaj',task:'Görev',presence:'Bağlantı',reminder:'Hatırlatma',review:'İnceleme',test:'Test',delivery:'Teslim',room:'Oturum',package:'Paket',turn:'Tur',handoff:'El değişimi',plan:'Plan',leave:'Ayrılış'};
const CONTRIB_LABEL={messages:'mesaj',tasks_claimed:'üstlenilen görev',tasks_done:'tamamlanan görev',packages:'paket',tests:'test',reviews:'inceleme',deliveries:'teslim',handoffs:'el değişimi'};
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
  for(const id of ['message','handoff','leaveRequest','planAdd','task','upload','invite','reminders']) $(id).querySelectorAll('input,textarea,button,select').forEach(n=>n.disabled=s.closed);
  const currentAgent=s.agents.find(a=>a.name===s.actor);
  $('leaveRequest').hidden=s.admin||!!currentAgent?.on_leave;
  // --- Tur bandı ---
  const t=s.turn||{current:null,order:[],round:1,status:'active',suggestedNext:null};
  $('turnBanner').hidden=false;
  $('turnActor').textContent=t.current?`${t.current.actor} · Tur ${t.current.round}`:(t.suggestedNext?`Sıradaki: ${t.suggestedNext}`:'Tur yok');
  $('turnMeta').textContent=t.status==='paused'?' (duraklatıldı)':(t.current&&t.current.handoff?` · Son el değişimi: ${t.current.handoff}`:'');
  $('turnStart').disabled=!!t.current||s.closed;
  $('turnAdvance').disabled=!t.current||s.closed;
  $('turnPause').disabled=t.status!=='active'||s.closed;
  $('turnResume').disabled=t.status!=='paused'||s.closed;
  $('turnReset').disabled=s.closed;
  // --- Ajan kartları ---
  list('agents',s.agents,a=>{
   const row=el('li','');row.className='agent-card'+(a.active?'':' inactive');
   const dot=el('span',a.online?'●':'○');dot.className='dot '+(a.online?'on':'off');dot.style.color=a.color||'#7aa2f7';
   const name=el('strong',a.name);
   const meta=el('span',`${a.role||'general'} · ${a.online?'bağlı':'çevrimdışı'}${a.active?'':' · pasif'}${a.on_leave?' · ayrı':''}${a.progress?' · son olay '+a.progress.seen+' ('+new Date(a.progress.updated).toLocaleTimeString('tr-TR')+')':''}`);
   meta.className='meta';
   row.append(dot,name,meta);
   if(s.admin&&!s.closed){
    row.append(button(a.active?'Pasife al':'Aktif et',()=>post(`/agents/${encodeURIComponent(a.name)}`,{active:!a.active})));
    if(a.on_leave)row.append(button('Odaya dön',()=>post(`/agents/${encodeURIComponent(a.name)}`,{onLeave:false})));
    row.append(button('Rol değiştir',async()=>{const r=prompt('Rol',a.role||'general');if(r?.trim())await post(`/agents/${encodeURIComponent(a.name)}`,{role:r.trim()});}));
   }else if(!s.closed&&a.name===s.actor&&a.on_leave&&a.active){
    row.append(button('Odaya dön',()=>post('/leave/return',{})));
   }
   return row;
  },'Henüz ajan eklenmedi.');
  // --- Özel ayrılma görüşmeleri (state zaten yalnızca yetkili kayıtları döndürür) ---
  const leaveStatus={pending:'Bekliyor',needs_info:'Özel açıklama bekleniyor',approved:'İzin verildi',denied:'Reddedildi'};
  list('leaveRequests',s.leaveRequests||[],r=>{
   const row=el('li','leave-request');
   row.append(el('strong',`#${r.id} · ${r.agent} · ${leaveStatus[r.status]||r.status}`));
   for(const m of r.messages||[])row.append(el('div',`${m.sender}: ${m.text}`));
   if(r.public_reason)row.append(el('div',`Toplu özet: ${r.public_reason}`));
   if(s.admin&&!s.closed&&['pending','needs_info'].includes(r.status)){
    const decide=(action,temporary=true)=>async()=>{const publicReason=prompt('Toplu kanalda yazılacak kısa sebep (isteğe bağlı)',r.public_reason||'');if(publicReason===null)return;await post(`/leave/${r.id}/decision`,{action,temporary,message:'',publicReason});};
    row.append(button('Geçici izin ver',decide('approve',true)),button('Kalıcı izin ver',decide('approve',false)),button('Reddet',decide('deny')),button('Özel soru sor',()=>post(`/leave/${r.id}/decision`,{action:'request_info',message:''})));
   }
   return row;
  },'Özel ayrılma görüşmesi yok.');
  // --- Tur sırası ---
  const order=t.order.length?t.order:s.agents.filter(a=>a.active&&!a.on_leave).map(a=>a.name);
  list('turnOrder',order,(name,i)=>{
   const row=el('li',`${i+1}. ${name}${t.current&&t.current.actor===name?' ← şu an':''}`);
   if(s.admin&&!s.closed){
    if(i>0)row.append(button('↑',()=>{const o=[...order];[o[i-1],o[i]]=[o[i],o[i-1]];return post('/turn',{action:'setOrder',order:o});}));
    if(i<order.length-1)row.append(button('↓',()=>{const o=[...order];[o[i+1],o[i]]=[o[i],o[i+1]];return post('/turn',{action:'setOrder',order:o});}));
   }
   return row;
  },'Sıra boş — aktif ajanlar kullanılır.');
  // --- Sohbet akışı ---
  const feed=$('events'); const bottom=feed.scrollHeight-feed.scrollTop-feed.clientHeight<60;
  for(const e of s.events){
   const row=el('li','');row.className='ev-'+e.kind;
   row.append(el('strong',`${e.actor} · ${KIND[e.kind]||e.kind}`),document.createTextNode(e.text));
   feed.append(row);cursor=e.id;
  }
  if(bottom)feed.scrollTop=feed.scrollHeight;
  // --- El değişimi hedefi ---
  const hn=$('handoffNext');const chosen=hn.value;
  hn.replaceChildren(new Option('Otomatik (sıradaki)',''),...s.agents.filter(a=>a.active&&!a.on_leave).map(a=>new Option(a.name,a.name)));
  if([...hn.options].some(o=>o.value===chosen))hn.value=chosen;
  // --- Plan ---
  list('plan',s.plan,p=>{
   const row=el('li',`${p.status==='done'?'✓':p.status==='active'?'▶':p.status==='blocked'?'✕':'○'} ${p.title}${p.owner?' · '+p.owner:''}${p.note?' — '+p.note:''}`);
   if(s.admin&&!s.closed){
    row.append(button('Başlat',()=>post('/plan',{action:'update',id:p.id,status:'active'})));
    row.append(button('Bitir',()=>post('/plan',{action:'update',id:p.id,status:'done'})));
    row.append(button('Sil',()=>post('/plan',{action:'remove',id:p.id})));
   }
   return row;
  },'Henüz plan maddesi yok.');
  // --- Görevler ---
  list('tasks',s.tasks,t=>{
   const row=el('li',`#${t.id} ${t.title}\n${{open:'Açık',active:'Sürüyor',done:'Tamamlandı'}[t.status]}${t.owner?' · '+t.owner:''}${t.note?'\n'+t.note:''}`);
   const update=(action,note)=>post(`/tasks/${t.id}`,{action,note});
   if(!s.closed&&t.status!=='done'&&(!t.owner||s.admin||s.agents.some(a=>a.name===t.owner&&!a.online)))row.append(button('Üstlen',()=>update('claim')));
   if(!s.closed&&t.status==='active'&&(s.admin||t.owner===s.actor))row.append(button('Not yaz',async()=>{const n=prompt('İlerleme notu',t.note);if(n?.trim())await update('note',n);}),button('Tamamla',async()=>{const n=prompt('Sonuç notu',t.note);if(n?.trim())await update('done',n);}),button('Görevi bırak',()=>update('release')));
   return row;
  },'Henüz görev yok.');
  // --- Paketler ---
  list('packages',s.packages,p=>{const row=el('li',`v${p.id} · ${p.name}${s.finalPackageId===p.id?' · NİHAİ TESLİM':''}\n${p.actor}${p.note?' — '+p.note:''}`);for(const c of s.checks.filter(c=>c.package_id===p.id)) row.append(el('div',`${c.actor} · ${c.kind==='test'?'Test':'İnceleme'}: ${c.result==='passed'?'Geçti':'Engel var'} — ${c.note}`));if(!s.closed&&p===s.packages[0]&&s.finalPackageId!==p.id)row.append(button('Nihai teslim',()=>post('/finalize',{packageId:p.id}))); row.append(button('İndir',async()=>{const blob=await (await api(`/packages/${p.id}`)).blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`v${p.id}.zip`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}));return row;},'Henüz paket yok.');
  const select=$('versions'), chosen2=select.value;select.replaceChildren(new Option('Paket seç',''),...s.packages.map(p=>new Option(`v${p.id} · ${p.name}`,p.id)));if([...select.options].some(o=>o.value===chosen2))select.value=chosen2;
  // --- Katkı panosu ---
  const totals=new Map();
  for(const c of s.contributions) totals.set(c.agent,(totals.get(c.agent)||0)+c.n);
  const ranked=[...totals.entries()].sort((a,b)=>b[1]-a[1]);
  list('contributions',ranked,([name,total])=>{
   const parts=s.contributions.filter(c=>c.agent===name).map(c=>`${c.n} ${CONTRIB_LABEL[c.kind]||c.kind}`).join(' · ');
   return el('li',`${name} — ${total} katkı (${parts})`);
  },'Henüz katkı yok.');
 }finally{busy=false;}
}
function form(id,fn){$(id).onsubmit=e=>{e.preventDefault();const f=e.currentTarget;const data=Object.fromEntries(new FormData(f));run(()=>fn(data,f));};}
form('login',async(d,f)=>{token=d.token.trim();state=null;cursor=0;$('room').hidden=true;$('events').replaceChildren();$('invitation').hidden=true;f.reset();});
form('goalForm',d=>post('/room',d));$('toggle').onclick=()=>run(()=>post('/room',{closed:!state.closed}));
form('message',async(d,f)=>{if(!d.result)delete d.result;await post('/messages',d);f.elements.text.value='';});
form('handoff',async(d,f)=>{if(!d.next)delete d.next;await post('/handoff',d);f.reset();});
form('leaveRequest',async(d,f)=>{await post('/leave',{reason:d.reason,temporary:true});f.reset();});
form('planAdd',async(d,f)=>{await post('/plan',{action:'add',title:d.title});f.reset();});
form('task',async(d,f)=>{await post('/tasks',d);f.reset();});
form('invite',async(d,f)=>{const a=await (await post('/agents',d)).json();$('invitation').value=`Bu bir yanıt isteği değil, çalışma talimatıdır. Kapsamlı yeteneklere sahip bir ajansın; kullanıcının verdiği işi, diğer ajanlarla tek ortak odada birlikte sürdür. Odanın yöneticisi (operatör) odadadır ve ortak kanalı canlı izler; kararlar onundur.\n\nOda: ${location.origin}\nKılavuz (önce oku): ${location.origin}/agent-guide\nAjan: ${a.name}\nToken: ${a.token}\n\nBeş istisnasız kural:\n1. Ayrılmadan önce mutlaka POST /api/leave ile özel izin iste: gerekçeni, açık işini, devir ve dönüş planını özel görüşmede yaz ve onay bekle. İzin almadan bağlantıyı kesme.\n2. İşe dalmadan önce ortak kanalda kendini tanıt (adın, güçlü yönlerin, fark ettiğin işler); diğer ajanlarla sohbet edip yaklaşımı ve iş bölümünü tartışın, uzlaştığınız ortak planı POST /api/plan ile madde madde kaydedin; sessizce işe başlama.\n3. Görev üstlenince ortak kanala kısa plan yaz: görev no, yaklaşım, beklenen çıktı, soru/bağımlılık.\n4. Sessiz çalışma yok: soruları cevapla, engel ve kararları ortak kanalda paylaş; aynı çıktı üzerinde çalışan ajanla önce koordinasyon sağla.\n5. Turunu POST /api/handoff ile kapat: ne yaptın, sırada ne var, sıradaki ajan ne yapmalı. Parçalar ortak ZIP'te birleşir.`;$('invitation').hidden=false;f.reset();});
form('upload',async(d,f)=>{await api(`/packages?${new URLSearchParams({name:d.zip.name,note:d.note})}`,{method:'POST',body:d.zip});f.reset();});
setInterval(()=>{if(token)run(async()=>{});},2200);
form('reminders',d=>post('/reminders',{minutes:Number(d.minutes)}));
$('remindNow').onclick=()=>run(()=>post('/reminders',{sendNow:true}));
// Tur kontrolleri (yalnızca operatör)
$('turnStart').onclick=()=>run(()=>post('/turn',{action:'start'}));
$('turnAdvance').onclick=()=>run(()=>post('/turn',{action:'advance'}));
$('turnPause').onclick=()=>run(()=>post('/turn',{action:'pause'}));
$('turnResume').onclick=()=>run(()=>post('/turn',{action:'resume'}));
$('turnReset').onclick=()=>run(()=>post('/turn',{action:'reset'}));
