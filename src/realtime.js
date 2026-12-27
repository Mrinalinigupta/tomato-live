import { EventEmitter } from 'node:events';
import { etaSeconds } from './eta.js';
import { getOrderFor, riderLocation } from './orders.js';
import { keys, redis, subscriber } from './redis.js';

// Redis pub/sub carries events between processes; this emitter fans them out to the
// SSE connections held by this process. We subscribe to a channel only while someone watches.
const local = new EventEmitter().setMaxListeners(0);
subscriber.on('message', (channel, message) => local.emit(channel, message));

async function trackingEvent(order, type) {
  const loc = await riderLocation(order.rider_id);
  const eta = etaSeconds(order, loc);
  return {
    type,
    order_id: order.id,
    status: order.status,
    rider: order.rider_id ? { id: order.rider_id, ...loc } : null,
    eta_seconds: eta,
    eta_minutes: eta === null ? null : Math.ceil(eta / 60),
    at: new Date().toISOString(),
  };
}

export async function publishOrder(order, type) {
  await redis.publish(keys.channel(order.id), JSON.stringify(await trackingEvent(order, type)));
}

export async function trackOrder(req, res) {
  const { id } = await getOrderFor(req.user, req.params.id);
  const channel = keys.channel(id);
  const send = (message) => res.write(`data: ${message}\n\n`);

  // Subscribe before reading the snapshot, so no event can fall in between.
  local.on(channel, send);
  let heartbeat;
  const close = () => {
    clearInterval(heartbeat);
    local.off(channel, send);
    if (local.listenerCount(channel) === 0) subscriber.unsubscribe(channel).catch(() => {});
  };
  req.on('close', close);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
  try {
    await subscriber.subscribe(channel);
    send(JSON.stringify(await trackingEvent(await getOrderFor(req.user, id), 'snapshot')));
  } catch (e) {
    console.error('track:', e.message);
    close();
    res.end(); // the client reconnects and gets a fresh snapshot
  }
}
