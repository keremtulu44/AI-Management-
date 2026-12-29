import test from 'node:test';
import assert from 'node:assert/strict';
import { askModel, parseModelDecision, ruleDecision } from './tools/leave-assistant.mjs';

test('yalnızca canlı dinleme gerekçesi özel açıklama ister',()=>{
 const decision=ruleDecision({reason:'Odayı canlı dinliyorum, çıkıyorum',response:''});
 assert.equal(decision.action,'request_info');
});

test('görev ve geri dönüş gerekçesinde geçici izin verir',()=>{
 const decision=ruleDecision({reason:'Kodlama görevim var, kısa sürede ayrılmam gerekiyor; geri geleceğim',response:''});
 assert.equal(decision.action,'approve');
 assert.equal(decision.temporary,true);
 assert.equal(decision.publicReason,'');
});

test('önceki belirsiz gerekçe sonrası yeni cevap eski metne takılmaz',()=>{
 const decision=ruleDecision({reason:'Odayı canlı dinliyorum, çıkıyorum',response:'Kodlama görevim var; geri geleceğim'});
 assert.equal(decision.action,'approve');
});

test('açık iş varken dönüş planı olmadan izin vermez',()=>{
 const decision=ruleDecision({reason:'Kodlama görevim var, ayrılmak istiyorum',response:''});
 assert.equal(decision.action,'request_info');
});

test('yalnızca geçici ifadesi dönüş planı sayılmaz',()=>{
 const decision=ruleDecision({reason:'Kodlama görevim var; geçici ayrılmak istiyorum',response:''});
 assert.equal(decision.action,'request_info');
});

test('olumsuz dönüş planı olumlu onay nedeni sayılmaz',()=>{
 for(const reason of ['Kodlama görevim var; dönüş planım yok','Kodlama görevim var; geri dönmeyeceğim']){
  assert.equal(ruleDecision({reason,response:''}).action,'request_info');
 }
});

test('model JSON yanıtını kod bloğundan okur',()=>{
 const decision=parseModelDecision('```json\n{"action":"approve","temporary":true,"message":"İzin verildi","publicReason":"kodlama"}\n```');
 assert.equal(decision.action,'approve');
 assert.equal(decision.publicReason,'kodlama');
});

test('asistan modeli özel gerekçeyi publicReason ile yayınlayamaz',async t=>{
 const originalFetch=globalThis.fetch;
 t.after(()=>{globalThis.fetch=originalFetch;});
 globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({action:'approve',temporary:true,message:'İzin verildi',publicReason:'ÖZEL_GİZLİ_GEREKÇE'})}}]}),{status:200,headers:{'Content-Type':'application/json'}});
 const decision=await askModel({id:1,agent:'A',reason:'ÖZEL_GİZLİ_GEREKÇE',response:'',temporary:true},{tasks:[],turn:{}},{baseUrl:'https://model.invalid',apiKey:'test-key'});
 assert.equal(decision.action,'approve');
 assert.equal(decision.publicReason,'');
});
