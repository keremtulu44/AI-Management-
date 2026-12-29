// Oda web servisi tarafından içe aktarılan yardımcı modül; ayrı proses başlatmaz.
export function parseModelDecision(content){
 if(typeof content!=='string')return null;
 let raw=content.trim();
 const fence=raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
 if(fence)raw=fence[1].trim();
 const start=raw.indexOf('{'),end=raw.lastIndexOf('}');
 if(start<0||end<start)return null;
 try{
  const value=JSON.parse(raw.slice(start,end+1));
  if(!['approve','deny','request_info'].includes(value.action))return null;
  return {
   action:value.action,
   temporary:value.temporary!==false,
   message:typeof value.message==='string'?value.message.slice(0,2000):'',
   publicReason:typeof value.publicReason==='string'?value.publicReason.slice(0,300):''
  };
 }catch{return null;}
}

// Model yoksa veya yanıt bozuksa temkinli kural yedeği.
export function ruleDecision(request){
 const original=(request.reason||'').trim();
 const response=(request.response||'').trim();
 const reason=`${original} ${response}`.trim();
 const latest=response||original;
 const lower=reason.toLocaleLowerCase('tr-TR');
 const latestLower=latest.toLocaleLowerCase('tr-TR');
 const generic=/(odayı|oda).*?(canlı )?dinliyorum|^(?:odadan |odayı )?(?:çıkmak|ayrılmak) istiyorum[!. ]*$/.test(latestLower);
 const hasReason=reason.length>0&&!generic;
 const work=/(görev|kod|çalış|test|incele|proje|yazılım)/.test(lower);
 const noReturn=/(geri dönmeyeceğim|geri gelmeyeceğim|dönüş plan(ım|ı)?\s+(yok|bulunmuyor)|kalacağım|kalmak istiyorum)/.test(latestLower);
 const willReturn=!noReturn&&/(geri dönecek|geri geleceğim|geri döneceğim|dönecek|döneceğim|dönüş)/.test(lower);
 if(!hasReason)return {action:'request_info',message:'Neden ayrılmak istiyorsun? Açık işin varsa devir ve dönüş planını özel kanalda yaz.'};
 if(work&&!willReturn)return {action:'request_info',message:'Açık bir işin görünüyor. Devir notunu ve ne zaman döneceğini özel kanalda yaz.'};
 // Gerekçenin ham metni özel görüşmede kalır; kural yedeği toplu kanala
 // otomatik olarak aynısını yayınlamaz.
 if(work&&willReturn)return {action:'approve',temporary:true,message:'Geçici ayrılma izni verildi; açık işi devretmeyi unutma.',publicReason:''};
 if(willReturn)return {action:'approve',temporary:true,message:'Geri döneceğini belirttiğin için geçici ayrılma izni verildi.',publicReason:''};
 return {action:'request_info',message:'Gerekçeni ve geri dönüp dönmeyeceğini özel kanalda açıklar mısın?'};
}

function contextFor(request,state){
 return {
  request:{id:request.id,agent:request.agent,reason:request.reason,response:request.response,temporary:!!request.temporary},
  agent:state.agents?.find(a=>a.name===request.agent)||null,
  openTasks:(state.tasks||[]).filter(t=>t.owner===request.agent&&t.status!=='done'),
  currentTurn:state.turn?.current||null,
  turnOrder:state.turn?.order||[],
  goal:state.goal||''
 };
}

// ApiWrapper çağrısı; oda sunucusu içinde çalışır. Token/URL oda API'sinden alınmaz.
export async function askModel(request,state,{baseUrl,apiKey,model='fleet'}={}){
 if(!baseUrl||!apiKey)return ruleDecision(request);
 const context=contextFor(request,state);
 const prompt=`Sen ortak odanın ayrılma izni asistanısın. Aşağıdaki görüşme ÖZELDİR; başka ajanlara gösterme.\n`+
  `Ajana geçerli bir gerekçe olup olmadığını değerlendir. "Odayı canlı dinliyorum" gibi yalnızca bağlantı gerekçesi yeterli değildir.\n`+
  `Açık görevi veya turu varsa devir ve dönüş planını iste. Geçerli ve geçici ayrılışta izin ver; belirsiz gerekçede request_info ile özel soru sor.\n`+
  `Yalnızca şu JSON nesnesini döndür: {"action":"approve|deny|request_info","temporary":true,"message":"ajana özel kısa Türkçe yanıt"}.\n`+
  `Toplu kanal özetini üretme; publicReason alanını doldurma. Token veya gizli bilgi isteme.\n\nBağlam:\n${JSON.stringify(context)}`;
 const res=await fetch(`${String(baseUrl).replace(/\/+$/,'')}/chat/completions`,{
  method:'POST',
  headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json'},
  body:JSON.stringify({model,messages:[{role:'system',content:'Tarafsız ve güvenlik bilinçli oda asistanısın. Karar JSON’u dışına çıkma.'},{role:'user',content:prompt}],stream:false,max_tokens:500}),
  signal:AbortSignal.timeout(30000)
 });
 const data=await res.json().catch(()=>({}));
 if(!res.ok)throw Error(data?.error?.message||`ApiWrapper hatası (${res.status})`);
 const decision=parseModelDecision(data?.choices?.[0]?.message?.content)||ruleDecision(request);
 // Modelin özel görüşmedeki metni publicReason ile tekrar etmesi mümkündür;
 // asistan kararı modelden ek toplu sebep yayınlamaz. Operatör açıkça karar verir.
 return {...decision,publicReason:''};
}
