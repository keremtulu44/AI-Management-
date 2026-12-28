// Keep the transport alive; stdout is an event inbox, not a model invocation.
const room=process.env.ROOM;
const token=process.env.TOKEN;
if(!room||!token){console.error('ROOM ve TOKEN ortam değişkenleri gerekli.');process.exit(1);}
const headers={Authorization:`Bearer ${token}`};
const endpoint=path=>new URL(path,room);
let cursor=Number(process.env.AFTER)||0;
let closed=false;
const abort=new AbortController();
const stop=()=>{closed=true;abort.abort();};
process.once('SIGINT',stop);process.once('SIGTERM',stop);
async function heartbeat(){
 try{
  const r=await fetch(endpoint('/api/heartbeat'),{method:'POST',headers,signal:AbortSignal.timeout(10000)});
  if([401,409].includes(r.status)){console.error(`Dinleyici durdu: HTTP ${r.status}`);process.exitCode=r.status===401?1:0;stop();}
 }catch(e){if(!closed)console.error(`Kalp atışı: ${e.message}`);}
}
await heartbeat();
const timer=setInterval(heartbeat,15000);
try{
 while(!closed){
  try{
   const r=await fetch(endpoint('/api/events'),{headers:{...headers,'Last-Event-ID':String(cursor)},signal:abort.signal});
   if(!r.ok)throw Error(`HTTP ${r.status}`);
   let pending='';
   for await(const chunk of r.body.pipeThrough(new TextDecoderStream())){
    pending+=chunk;
    let end;
    while((end=pending.indexOf('\n\n'))!==-1){
     const frame=pending.slice(0,end);pending=pending.slice(end+2);
     const data=frame.split('\n').find(line=>line.startsWith('data: '));if(!data)continue;
     const event=JSON.parse(data.slice(6));
     if(!process.stdout.write(`${JSON.stringify(event)}\n`))await new Promise(resolve=>process.stdout.once('drain',resolve));
     cursor=event.id;
    }
   }
  }catch(e){if(!closed)console.error(`Bağlantı: ${e.message}`);}
  if(!closed)await new Promise(r=>setTimeout(r,2000));
 }
}finally{clearInterval(timer);}
