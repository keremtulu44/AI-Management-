// Yerel orkestratör daemon'ı — oda sürekli çalışsın diye tur zincirini izler.
//
// Ne yapar:
//  - SSE ile oda olaylarını dinler (Last-Event-ID ile yeniden bağlanır).
//  - Bir tur / el değişimi olayı gördüğünde sıradaki ajanı RUNNER_URL'e bildirir
//    (yapılandırılmış JSON: tur, plan, açık görevler, son olaylar).
//  - Tur sahibi uzun süre sessiz kalırsa ve yapılacak iş varsa sıradaki ajana
//    geçişi tetikleyebilir (opsiyonel, ORCHESTRATOR_ADVANCE=1).
//  - 15 saniyede bir heartbeat gönderir (dinleyici varlığı).
//
// Bu süreç model çağırmaz; yalnızca koordinasyon yapar. RUNNER_URL verilmezse
// olayları stdout'a JSON olarak yazar (listen.mjs ile aynı davranış + tur takibi).
//
// Kullanım:
//   ROOM=https://ornek.onrender.com TOKEN=... RUNNER_URL=https://runner/ornek node tools/orchestrator.mjs
//   ROOM=http://localhost:3000 TOKEN=... node tools/orchestrator.mjs   (sadece izleme)

import { pathToFileURL } from 'node:url';
const ROOM = (process.env.ROOM || 'http://localhost:3000').replace(/\/$/, '');
const TOKEN = process.env.TOKEN || '';
const RUNNER_URL = process.env.RUNNER_URL || '';
const RUNNER_SECRET = process.env.RUNNER_SECRET || '';
const ADVANCE = process.env.ORCHESTRATOR_ADVANCE === '1';
const STALL_MS = Number(process.env.STALL_MS || 120000);

// Sunucu tur olayını "Sıra: <ajan adı> (Tur N)" biçiminde yazar; isim boşluk
// ve parantez içerebilir. Tur numarasından sonraki olay ayıracını da kontrol
// ederek adı alır; başındaki ve sonundaki boşlukları temizler.
export function parseTurnActor(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/^Sıra:\s*(.*?)\s*\(Tur\s+\d+\)(?:\s+—\s+|\s*$)/i);
  return m ? m[1].trim() : null;
}

const headers = { Authorization: `Bearer ${TOKEN}` };
let lastId = Number(process.env.AFTER || 0);
let lastEventAt = Date.now();
let currentTurn = null;

async function api(path, options = {}) {
  const res = await fetch(`${ROOM}${path}`, { ...options, headers: { ...headers, ...options.headers }, signal: options.signal || AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`${path} → ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function notifyRunner(actor, turnId, handoff) {
  if (!RUNNER_URL) return;
  const state = await api('/api/state?after=0');
  const payload = {
    event: 'turn', turnId, actor, round: state.turn?.round ?? 1,
    room: ROOM, goal: state.goal, handoff,
    plan: state.plan, openTasks: state.tasks.filter(t => t.status !== 'done'),
    recentEvents: state.events.slice(-20),
  };
  const h = { 'Content-Type': 'application/json' };
  if (RUNNER_SECRET) h['X-Runner-Secret'] = RUNNER_SECRET;
  await fetch(RUNNER_URL, { method: 'POST', headers: h, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) })
    .catch(e => console.error('Runner webhook hatası:', e.message));
}

async function heartbeatLoop() {
  for (;;) {
    try { await api('/api/heartbeat', { method: 'POST' }); } catch (e) { console.error('heartbeat:', e.message); }
    await new Promise(r => setTimeout(r, 15000));
  }
}

async function stallLoop() {
  for (;;) {
    await new Promise(r => setTimeout(r, Math.max(5000, STALL_MS / 2)));
    if (!ADVANCE || !currentTurn) continue;
    if (Date.now() - lastEventAt > STALL_MS) {
      try {
        const s = await api('/api/state?after=0');
        // Boş odada sürekli tur üretme; sunucunun hasPendingWork kuralıyla aynı
        // iş ölçütünü kullan (final işaretli oda tamamlanmış sayılır).
        const pending = !s.finalPackageId && (
          s.tasks.some(t => t.status !== 'done') ||
          s.plan.some(p => p.status !== 'done') ||
          !!s.goal ||
          s.packages.length > 0
        );
        if (pending && s.turn?.current && s.turn.current.actor === currentTurn.actor) {
          console.log(`[orkestratör] tur sahibi ${currentTurn.actor} sessiz — sıradaki ajana geçiliyor`);
          await api('/api/turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'advance', reason: 'orkestratör: tur süresi doldu' }) });
        }
      } catch (e) { console.error('stall kontrolü:', e.message); }
    }
  }
}

async function listen() {
  const res = await fetch(`${ROOM}/api/events?after=${lastId}`, { headers: { ...headers, 'Last-Event-ID': String(lastId) } });
  if (!res.ok) throw new Error(`SSE → ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
      const dataLine = block.split('\n').find(l => l.startsWith('data:'));
      if (!dataLine) continue;
      const evt = JSON.parse(dataLine.slice(5));
      lastId = evt.id; lastEventAt = Date.now();
      console.log(JSON.stringify(evt));
      if (evt.kind === 'turn') {
        // Sunucu zaten RUNNER_URL'i bilgilendirmiş olabilir; burada da bildir
        // (sunucu webhook'u yoksa bu yedek zincir çalışır). El değişimi de
        // advanceTurn ile bir "turn" olayı ürettiği için buradan kapsanır.
        const actor = parseTurnActor(evt.text);
        if (actor) {
          if (!process.env.SERVER_WEBHOOK) notifyRunner(actor, evt.id, '').catch(e => console.error('notify:', e.message));
          currentTurn = { actor, at: Date.now() };
        } else {
          // Tur sonu veya sıfırlama olayında yeni bir aktör yoktur; eski
          // sahibin sessizlik sayacını tutmak yerine takibi kapat.
          currentTurn = null;
        }
      }
    }
  }
}

// Yalnızca doğrudan çalıştırıldığında (node tools/orchestrator.mjs) döngüleri
// başlat; modül testlerde içe aktarıldığında arkada işlem açılmaz.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (!TOKEN) { console.error('TOKEN gerekli.'); process.exit(1); }
  heartbeatLoop();
  stallLoop();
  for (;;) {
    try { await listen(); } catch (e) { console.error('SSE koptu, yeniden bağlanılıyor:', e.message); }
    await new Promise(r => setTimeout(r, 3000));
  }
}
