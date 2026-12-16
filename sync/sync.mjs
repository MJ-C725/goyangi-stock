// 토스포스 판매를 불러와 고양이서랍 재고에서 자동으로 빼 주는 작업
// GitHub Actions가 30분마다 실행해요. 비밀값은 저장소 Secrets에만 있어요.
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { getFirestore, doc, collection, getDocs, runTransaction, setDoc, arrayUnion } from 'firebase/firestore';

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyDa3ZmIoPISPwFnlcCn6oPsft92UsYG66I',
  authDomain: 'goyangi-drawer-ff892.firebaseapp.com',
  projectId: 'goyangi-drawer-ff892',
  appId: '1:59337100816:web:7707922f1ad85017840495',
};
const env = k => { const v = (process.env[k] || '').trim(); if (!v) throw new Error(`설정값 ${k} 이(가) 없어요`); return v; };
const MERCHANT = env('TOSS_MERCHANT_ID');
const API = `https://open-api.tossplace.com/api-public/openapi/v1/merchants/${MERCHANT}`;
const KEEP_MS = 14 * 864e5;       // 처리한 주문 기록을 14일 보관
const WINDOW_MS = 3 * 864e5;      // 최근 3일 안에 바뀐 주문을 살펴봐요
const DRY = process.env.DRY_RUN === '1';

const nk = v => String(v ?? '').replace(/\s+/g, ' ').trim();
const kstDay = ms => new Date(ms + 9 * 36e5).toISOString().slice(0, 10);
const round = n => Math.round(n * 1000) / 1000;

async function toss(path, params) {
  const u = new URL(API + path);
  for (const [k, v] of Object.entries(params || {})) if (v != null) u.searchParams.set(k, v);
  for (let tries = 0; ; tries++) {
    const r = await fetch(u, { headers: { 'x-access-key': env('TOSS_ACCESS_KEY'), 'x-secret-key': env('TOSS_SECRET_KEY'), 'Content-Type': 'application/json' } });
    if (r.status === 429 && tries < 5) { await new Promise(s => setTimeout(s, 1500)); continue; }
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || j.resultType !== 'SUCCESS') throw new Error(`토스 API 오류 ${r.status} ${j?.error?.errorCode || ''} ${j?.error?.reason || ''} (event ${r.headers.get('x-toss-event-id') || '-'})`);
    return j.success;
  }
}

async function fetchOrders(fromIso, toIso) {
  const out = []; let cursor = null;
  do {
    const s = await toss('/order/orders/by-cursor', { from: fromIso, to: toIso, size: 100, sortOrder: 'ASC', cursor });
    out.push(...(s.items || []));
    cursor = s.cursor || null;
  } while (cursor && out.length < 5000);
  return out;
}

const app = initializeApp(FIREBASE_CONFIG);
await signInWithEmailAndPassword(getAuth(app), env('BOT_EMAIL'), env('BOT_PASSWORD'));
const fs = getFirestore(app);
const stateRef = doc(fs, 'meta', 'tossSync');

const now = Date.now();
// 처음 실행할 때는 "지금부터"의 판매만 반영해요 (예전 판매를 두 번 빼지 않도록)
const first = await runTransaction(fs, async t => {
  const s = await t.get(stateRef);
  if (s.exists() && s.data().startAt) return s.data();
  const d = { startAt: process.env.START_AT ? Date.parse(process.env.START_AT) : now, processed: {} };
  if (!DRY) t.set(stateRef, d, { merge: true });
  return d;
});
const startAt = first.startAt;
const from = new Date(Math.max(startAt, now - WINDOW_MS)).toISOString();
const orders = await fetchOrders(from, new Date(now).toISOString());
console.log(`주문 ${orders.length}건 확인 (기준 ${from} 부터)`);

// 재고 품목 (stock/c0, c1 … 안의 items 맵)
const chunkIds = (await getDocs(collection(fs, 'stock'))).docs.map(d => d.id);

const result = await runTransaction(fs, async t => {
  const st = await t.get(stateRef);
  const state = st.exists() ? st.data() : {};
  const processed = { ...(state.processed || {}) };
  const chunks = {};
  for (const c of chunkIds) { const s = await t.get(doc(fs, 'stock', c)); chunks[c] = s.exists() ? (s.data().items || {}) : {}; }
  const byCode = new Map(), byName = new Map();
  for (const c in chunks) for (const id in chunks[c]) {
    const it = chunks[c][id]; if (!it || it.cat === '카페') continue;
    const ref = { c, id, it };
    if (nk(it.code)) byCode.set(nk(it.code), ref);
    if (nk(it.name) && !byName.has(nk(it.name))) byName.set(nk(it.name), ref);
  }

  const delta = new Map();   // "c|id" → { ref, q }
  const unmatched = {};
  let applied = 0, reverted = 0;
  const add = (li, sign) => {
    const q = Number(li.quantity) || 0; if (!q) return;
    const code = nk(li.item?.code), name = nk(li.item?.title);
    const ref = (code && byCode.get(code)) || (name && byName.get(name));
    if (!ref) { if (sign < 0 && name) unmatched[name] = (unmatched[name] || 0) + q; return; }
    const k = ref.c + '|' + ref.id; const d = delta.get(k) || { ref, q: 0 }; d.q += sign * q; delta.set(k, d);
  };
  for (const o of orders) {
    const done = processed[o.id]?.s;
    const at = Date.parse(o.completedAt || o.createdAt || '') || 0;
    if (o.orderState === 'COMPLETED' && !done) {
      if (at < startAt) { processed[o.id] = { s: 'skip', t: now }; continue; }
      for (const li of o.lineItems || []) add(li, -1);
      processed[o.id] = { s: 'C', t: now }; applied++;
    } else if (o.orderState === 'CANCELLED' && done !== 'X') {
      if (done === 'C') { for (const li of o.lineItems || []) add(li, +1); reverted++; }
      processed[o.id] = { s: 'X', t: now };
    }
  }
  for (const id in processed) if (now - (processed[id].t || 0) > KEEP_MS) delete processed[id];

  const logs = [];
  const perChunk = {};
  for (const { ref, q } of delta.values()) {
    if (!q) continue;
    const before = Number(ref.it.qty) || 0, after = round(before + q);
    (perChunk[ref.c] = perChunk[ref.c] || {})[`items.${ref.id}.qty`] = after;
    perChunk[ref.c][`items.${ref.id}.updatedAt`] = now;
    logs.push({ id: ref.id, name: ref.it.name, cat: ref.it.cat, type: q < 0 ? '판매' : '입고', delta: q, after, memo: q < 0 ? '토스 자동 반영' : '토스 주문 취소 자동 반영', at: now });
  }
  if (!DRY) {
    for (const c in perChunk) t.update(doc(fs, 'stock', c), perChunk[c]);
    const prevUn = state.unmatched || {};
    for (const n in unmatched) prevUn[n] = (prevUn[n] || 0) + unmatched[n];
    t.set(stateRef, { startAt, processed, lastRunAt: now, lastApplied: applied, lastReverted: reverted, unmatched: prevUn }, { merge: false });
  }
  return { applied, reverted, items: logs.length, logs, unmatched: Object.keys(unmatched).length };
});

if (!DRY && result.logs.length) await setDoc(doc(fs, 'logs', kstDay(now)), { day: kstDay(now), entries: arrayUnion(...result.logs) }, { merge: true });
console.log(`${DRY ? '[연습] ' : ''}새 주문 ${result.applied}건, 취소 되돌림 ${result.reverted}건, 바뀐 품목 ${result.items}개, 재고에 없는 상품 ${result.unmatched}종`);
process.exit(0);
