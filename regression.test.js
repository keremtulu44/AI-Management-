import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startRoom(t, env = {}) {
 const dir = await mkdtemp(join(tmpdir(), 'ajan-review-'));
 const socket = createServer().listen(0, '127.0.0.1');
 await once(socket, 'listening');
 const port = socket.address().port;
 await new Promise(resolve => socket.close(resolve));
 const server = spawn(process.execPath, ['server.js'], {
  env: { ...process.env, PORT: String(port), DATA_DIR: dir, OPERATOR_TOKEN: 'review-admin', APIWRAPPER_BASE_URL: '', APIWRAPPER_API_KEY: '', ...env },
  stdio: 'ignore',
 });
 t.after(async () => {
  if (server.exitCode === null && server.signalCode === null) {
   const stopped = once(server, 'exit');
   server.kill();
   await stopped;
  }
  await rm(dir, { recursive: true, force: true });
 });
 const url = `http://127.0.0.1:${port}`;
 let ready = false;
 for (let i = 0; i < 80; i++) {
  try { ready = (await fetch(url)).ok; if (ready) break; } catch {}
  await wait(25);
 }
 assert.ok(ready, 'test sunucusu açılmalı');
 async function call(path, token = 'review-admin', data, code = 200) {
  const res = await fetch(url + '/api' + path, {
   method: data === undefined ? 'GET' : 'POST',
   headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
   body: data === undefined ? undefined : JSON.stringify(data),
  });
  const body = await res.text();
  assert.equal(res.status, code, `${path}: ${body}`);
  return body ? JSON.parse(body) : null;
 }
 return { url, call };
}

async function makeAgent(call, name) {
 return call('/agents', 'review-admin', { name }, 201);
}

test('boş tur sırasında tam döngü ve sıfırlama tur sayacını doğru tutar', async t => {
 const { call } = await startRoom(t, { STALL_MS: '100000' });
 const a = await makeAgent(call, 'A');
 const b = await makeAgent(call, 'B');
 const c = await makeAgent(call, 'C');
 await call('/turn', 'review-admin', { action: 'start' });
 const current = async () => (await call('/state')).turn.current;
 assert.equal((await current()).actor, 'A');
 assert.equal((await current()).round, 1);
 for (const [who, next, actor, round] of [[a, 'B', 'B', 1], [b, 'C', 'C', 1], [c, 'A', 'A', 2], [a, 'B', 'B', 2]]) {
  await call('/handoff', who.token, { text: 'devrediyorum', next });
  assert.equal((await current()).actor, actor);
  assert.equal((await current()).round, round);
 }
 await call('/turn', 'review-admin', { action: 'reset' });
 let state = await call('/state');
 assert.equal(state.turn.current, null);
 assert.equal(state.turn.round, 1);
 await call('/turn', 'review-admin', { action: 'start' });
 assert.equal((await current()).round, 1);
 await call('/turn', 'review-admin', { action: 'setOrder', order: ['A', 'A', 'B', 'C'] });
 state = await call('/state');
 assert.deepEqual(state.turn.order, ['A', 'B', 'C']);

 // Döngünün ilk ajanı pasifleşirse kalan ajanlarda sayaç durmamalı.
 await call('/turn', 'review-admin', { action: 'reset' });
 await call('/turn', 'review-admin', { action: 'setOrder', order: ['A', 'B', 'C'] });
 await call('/turn', 'review-admin', { action: 'start' });
 assert.equal((await current()).actor, 'A');
 await call('/handoff', a.token, { text: 'A devri', next: 'B' });
 await call('/handoff', b.token, { text: 'B devri', next: 'C' });
 await call('/agents/A', 'review-admin', { active: false });
 await call('/handoff', c.token, { text: 'C devri', next: 'B' });
 assert.equal((await current()).actor, 'B');
 assert.equal((await current()).round, 2);
 await call('/handoff', b.token, { text: 'B devri 2', next: 'C' });
 assert.equal((await current()).round, 2);
 await call('/handoff', c.token, { text: 'C devri 2', next: 'B' });
 assert.equal((await current()).round, 3);

 await call('/agents/B', 'review-admin', { active: false });
 await call('/agents/C', 'review-admin', { active: false });
 await call('/turn', 'review-admin', { action: 'advance' });
 state = await call('/state');
 assert.equal(state.turn.current, null);
 assert.ok(state.events.some(e => e.text.includes('Tur sona erdi')));
});

test('özel ayrılma metni yayınlanmaz; kalıcı izin kendi dönüşüyle iptal edilemez', async t => {
 const { call } = await startRoom(t, { PRESENCE_MS: '200', STALL_MS: '100000' });
 const a = await makeAgent(call, 'A');
 const b = await makeAgent(call, 'B');
 const secret = 'ÖZEL_GİZLİ_GEREKÇE';
 const request = await call('/leave', a.token, { reason: `${secret} geçici dönüş planım yok`, temporary: true }, 202);
 await call(`/leave/${request.id}/decision`, 'review-admin', { action: 'approve', temporary: true });
 let state = await call('/state');
 assert.ok(!state.events.some(e => e.text.includes(secret)));
 assert.ok(!state.events.some(e => e.text.includes('A') && e.text.includes('geri döneceğini söyledi')));
 assert.equal((await call('/state', b.token)).leaveRequests.length, 0);

 const permanent = await makeAgent(call, 'C');
 const permanentRequest = await call('/leave', permanent.token, { reason: 'kalıcı ayrılmak istiyorum', temporary: false }, 202);
 await call(`/leave/${permanentRequest.id}/decision`, 'review-admin', { action: 'approve', temporary: false });
 await call('/leave/return', permanent.token, {}, 409);
 state = await call('/state');
 assert.equal(state.agents.find(a => a.name === 'C').active, 0);
 assert.equal(state.agents.find(a => a.name === 'C').on_leave, 1);
 await call('/messages', permanent.token, { text: 'izinliyken çalışma' }, 409);

 const offline = await makeAgent(call, 'D');
 const offlineSecret = 'ÖZEL_OFFLINE_SIRRI';
 await call('/leave', offline.token, { reason: offlineSecret, temporary: true }, 202);
 let offlineEvent;
 for (let i = 0; i < 40; i++) {
  state = await call('/state');
  offlineEvent = state.events.find(e => e.kind === 'leave' && e.text.includes('D') && e.text.includes('izinsiz'));
  if (offlineEvent) break;
  await wait(100);
 }
 assert.ok(offlineEvent, 'izinsiz çevrimdışı bildirimi gelmeli');
 assert.ok(!state.events.some(e => e.text.includes(offlineSecret)));
});

test('tur ve görev yazıları yetki ve durum kurallarını uygular', async t => {
 const { call } = await startRoom(t, { STALL_MS: '100000' });
 await call('/turn', 'review-admin', { action: 'start' }, 409);
 const a = await makeAgent(call, 'A');
 const b = await makeAgent(call, 'B');
 await call('/turn', 'review-admin', { action: 'start' });
 await call('/handoff', b.token, { text: 'ben devrediyorum', next: 'A' }, 409);
 assert.equal((await call('/state')).turn.current.actor, 'A');

 await call('/tasks', 'review-admin', { title: 'görev' }, 201);
 await call('/tasks/1', 'review-admin', { action: 'done', note: 'açık görevi bitiremez' }, 409);
 await call('/tasks/1', 'review-admin', { action: 'claim' });
 await call('/tasks/1', b.token, { action: 'claim' }, 409);
 await call('/tasks/1', 'review-admin', { action: 'release' });
 await call('/tasks/1', a.token, { action: 'claim' });
 await call('/tasks/1', b.token, { action: 'claim' }, 409);
 await call('/tasks/1', a.token, { action: 'release' });
 await call('/tasks/1', b.token, { action: 'claim' });
 assert.equal((await call('/state')).tasks[0].owner, 'B');
 await call('/tasks/1', b.token, { action: 'release' });
 await call('/tasks/1', a.token, { action: 'claim' });
 await call('/agents/A', 'review-admin', { active: false });
 await call('/tasks/1', b.token, { action: 'claim' });
 assert.equal((await call('/state')).tasks[0].owner, 'B');
 await call('/tasks/1', b.token, { action: 'done', note: 'tamamlandı' });
 await call('/tasks/1', 'review-admin', { action: 'done', note: 'tekrar sayılamaz' }, 409);

 await call('/handoff', 'review-admin', { text: 'geçersiz hedef', next: {} }, 400);
 await call('/agents/%', 'review-admin', {}, 400);
 await call('/plan', 'review-admin', { action: 'add', title: 'plan' }, 201);
 await call('/plan', 'review-admin', { action: 'update', id: 1, owner: 'A' });
 await call('/plan', 'review-admin', { action: 'update', id: 1, owner: '' });
 assert.equal((await call('/state')).plan[0].owner, '');
});

test('SSE akışını açmak heartbeat yerine geçmez', async t => {
 const { url, call } = await startRoom(t, { PRESENCE_MS: '250', STALL_MS: '100000' });
 const a = await makeAgent(call, 'SSE');
 await call('/heartbeat', a.token, {});
 await wait(350);
 const controller = new AbortController();
 const stream = await fetch(url + '/api/events', { headers: { Authorization: `Bearer ${a.token}` }, signal: controller.signal });
 assert.equal(stream.status, 200);
 await stream.body.cancel();
 controller.abort();
 const state = await call('/state');
 assert.equal(state.agents.find(agent => agent.name === 'SSE').online, false);
});

test('süreklilik bekçisi yeni odada çalışır fakat boş odada tur üretmez', async t => {
 const env = { PRESENCE_MS: '100', STALL_MS: '1000' };
 const [withWork, empty] = await Promise.all([startRoom(t, env), startRoom(t, env)]);
 async function setup(room, withTask) {
  await makeAgent(room.call, 'A');
  await makeAgent(room.call, 'B');
  if (withTask) await room.call('/tasks', 'review-admin', { title: 'açık iş' }, 201);
  await room.call('/turn', 'review-admin', { action: 'start' });
 }
 await Promise.all([setup(withWork, true), setup(empty, false)]);
 const workAdvance = (async () => {
  for (let i = 0; i < 32; i++) {
   await wait(250);
   const state = await withWork.call('/state');
   if (state.turn.current?.actor !== 'A') return state;
  }
  return null;
 })();
 const [advanced, emptyState] = await Promise.all([
  workAdvance,
  wait(5600).then(() => empty.call('/state')),
 ]);
 assert.ok(advanced, 'açık iş varken çevrimdışı tur sahibi devredilmeli');
 assert.equal(advanced.turn.current.actor, 'B');
 assert.equal(emptyState.turn.current.actor, 'A');
 assert.equal(emptyState.events.filter(e => e.kind === 'turn').length, 1);
});

test('hatırlatmalar çalışma kurallarını dönüşümlü ve özel metin içermeden gönderir', async t => {
 const { call } = await startRoom(t, { STALL_MS: '100000' });
 await makeAgent(call, 'Reminder');
 for (let i = 0; i < 6; i++) await call('/reminders', 'review-admin', { sendNow: true });
 const state = await call('/state');
 const reminders = state.events.filter(e => e.kind === 'reminder');
 assert.equal(reminders.length, 6);
 assert.equal(new Set(reminders.slice(0, 5).map(e => e.text)).size, 5, 'beş farklı kural döndürülmeli');
 assert.equal(reminders[5].text, reminders[0].text, 'döngü başa sarmalı');
 assert.ok(reminders.some(e => /POST \/api\/leave/.test(e.text)));
 assert.ok(reminders.some(e => /görev no/.test(e.text) && /koordinasyon/.test(e.text)));
 assert.ok(reminders.some(e => /handoff/.test(e.text)));
 assert.ok(!reminders.some(e => /ÖZEL_GİZLİ/.test(e.text)));
});
