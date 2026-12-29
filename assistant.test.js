import test from 'node:test';
import assert from 'node:assert/strict';
import { parseModelDecision, ruleDecision } from './tools/leave-assistant.mjs';

test('yalnızca canlı dinleme gerekçesi özel açıklama ister',()=>{
 const decision=ruleDecision({reason:'Odayı canlı dinliyorum, çıkıyorum',response:''});
 assert.equal(decision.action,'request_info');
});

test('görev ve geri dönüş gerekçesinde geçici izin verir',()=>{
 const decision=ruleDecision({reason:'Kodlama görevim var, kısa sürede ayrılmam gerekiyor; geri geleceğim',response:''});
 assert.equal(decision.action,'approve');
 assert.equal(decision.temporary,true);
});

test('önceki belirsiz gerekçe sonrası yeni cevap eski metne takılmaz',()=>{
 const decision=ruleDecision({reason:'Odayı canlı dinliyorum, çıkıyorum',response:'Kodlama görevim var; geri geleceğim'});
 assert.equal(decision.action,'approve');
});

test('açık iş varken dönüş planı olmadan izin vermez',()=>{
 const decision=ruleDecision({reason:'Kodlama görevim var, ayrılmak istiyorum',response:''});
 assert.equal(decision.action,'request_info');
});

test('model JSON yanıtını kod bloğundan okur',()=>{
 const decision=parseModelDecision('```json\n{"action":"approve","temporary":true,"message":"İzin verildi","publicReason":"kodlama"}\n```');
 assert.equal(decision.action,'approve');
 assert.equal(decision.publicReason,'kodlama');
});
