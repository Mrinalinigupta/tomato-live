// Simulator: moving riders and real orders against a running server, over HTTP only.
//   node scripts/simulate.js [url] [riders] [orders] [seconds]
import { createHmac, randomUUID } from 'node:crypto';

const [url = 'http://localhost:3000', R = 100, O = 200, S = 60] = process.argv.slice(2);
const [riderCount, orderCount, seconds] = [Number(R), Number(O), Number(S)];
const secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const near = { lat: 12.9716 + Math.random() * 0.5, lng: 77.5946 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const latencies = [];
const problems = [];

async function api(method, path, token, body, headers = {}) {
  const started = performance.now();
  const res = await fetch(url + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
    body: typeof body === 'string' ? body : body && JSON.stringify(body),
  });
  latencies.push(performance.now() - started);
  const json = await res.json();
  if (res.status >= 500) problems.push(`${res.status} ${method} ${path}`);
  return { status: res.status, body: json };
}

const world = (await api('POST', '/api/eval/actors', null, { riders: riderCount, restaurants: 20, customers: 50, near, rider_capacity: 2 })).body;
const orders = new Map(); // id -> { readyAt, assignedAt, rider }
const load = new Map(world.riders.map((r) => [r.id, 0]));
let running = true;
let delivered = 0;
let maxLoad = 0;

async function runRider(r) {
  let pos = { lat: near.lat + (Math.random() - 0.5) * 0.03, lng: near.lng + (Math.random() - 0.5) * 0.03 };
  await sleep(Math.random() * 1000);
  for (let tick = 0; running; tick++) {
    if (tick % 5 === 0) {
      pos = { lat: pos.lat + (Math.random() - 0.5) * 0.001, lng: pos.lng + (Math.random() - 0.5) * 0.001 };
      await api('POST', `/api/riders/${r.id}/location`, r.token, pos);
    }
    const { offers = [] } = (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body;
    await Promise.all(offers.map(async (offer) => {
      if (Math.random() < 0.05) return api('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/decline`, r.token);
      const res = await api('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, r.token);
      if (res.status !== 200) return;
      const order = orders.get(offer.order_id);
      if (order.rider) problems.push(`DOUBLE ASSIGNMENT ${offer.order_id}`);
      Object.assign(order, { rider: r.id, assignedAt: Date.now() });
      load.set(r.id, load.get(r.id) + 1);
      maxLoad = Math.max(maxLoad, load.get(r.id));
      if (load.get(r.id) > r.capacity) problems.push(`OVER CAPACITY ${r.id}`);
      deliver(r, offer.order_id);
    }));
    await sleep(1000);
  }
}

async function deliver(r, id) {
  await sleep(3000 + Math.random() * 4000);
  await api('POST', `/api/orders/${id}/status`, r.token, { status: 'PICKED_UP' });
  await sleep(5000 + Math.random() * 8000);
  load.set(r.id, load.get(r.id) - 1); // before the call: the server may re-offer immediately
  const res = await api('POST', `/api/orders/${id}/status`, r.token, { status: 'DELIVERED' });
  if (res.status === 200) delivered += 1;
  else problems.push(`deliver ${id}: ${JSON.stringify(res.body)}`);
}

async function runOrder(i) {
  await sleep((i / orderCount) * seconds * 1000);
  const customer = world.customers[i % world.customers.length];
  const shop = world.restaurants[i % world.restaurants.length];
  const { body: order } = await api('POST', '/api/orders', customer.token,
    { restaurant_id: shop.id, items: [{ name: 'Thali', qty: 1 + (i % 3), price: 180 }] }, { 'Idempotency-Key': randomUUID() });
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  await api('POST', '/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}` });
  orders.set(order.id, { readyAt: Date.now() });
  const ready = await api('POST', `/api/orders/${order.id}/status`, shop.token, { status: 'READY' });
  if (ready.status !== 200) problems.push(`ready ${order.id}: ${JSON.stringify(ready.body)}`);
}

console.log(`${riderCount} riders, ${orderCount} orders over ${seconds}s against ${url}`);
const riders = world.riders.map(runRider);
await sleep(1500);
await Promise.all(Array.from({ length: orderCount }, (_, i) => runOrder(i)));
for (const end = Date.now() + 90_000; delivered < orderCount && Date.now() < end;) await sleep(500);
running = false;
await Promise.all(riders);

const pct = (list, p) => Math.round(list.sort((a, b) => a - b)[Math.floor(list.length * p)] ?? 0);
const waits = [...orders.values()].filter((o) => o.assignedAt).map((o) => o.assignedAt - o.readyAt);
console.log({
  delivered: `${delivered}/${orderCount}`,
  double_assignments: problems.filter((p) => p.startsWith('DOUBLE')).length,
  over_capacity: problems.filter((p) => p.startsWith('OVER')).length,
  max_orders_on_one_rider: maxLoad,
  ready_to_assigned_ms: { p50: pct(waits, 0.5), p95: pct(waits, 0.95) },
  http_ms: { requests: latencies.length, p50: pct(latencies, 0.5), p95: pct(latencies, 0.95) },
  problems: problems.slice(0, 10),
});
process.exit(problems.length || delivered < orderCount ? 1 : 0);
