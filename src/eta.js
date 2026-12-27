import { config } from './config.js';

const rad = (d) => (d * Math.PI) / 180;

export function distanceM(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

export const travelSec = (a, b) => (distanceM(a, b) * config.roadFactor) / (config.riderSpeedKmh / 3.6);

// Seconds until delivery = work left at the kitchen + rider to pickup + pickup to drop.
export function etaSeconds(order, rider, now = Date.now()) {
  if (order.status === 'DELIVERED') return 0;
  if (order.status === 'CANCELLED') return null;
  if (order.status === 'PICKED_UP') return Math.round(travelSec(rider || order.pickup, order.drop));

  const toDrop = travelSec(order.pickup, order.drop);
  const toPickup = rider ? travelSec(rider, order.pickup) : 300; // no rider yet: assume 5 minutes
  const prepEnds = (order.accepted_at || now) + config.prepMinutes * 60_000;
  const prepLeft = order.status === 'READY' ? 0 : Math.max(60, (prepEnds - now) / 1000);
  return Math.round(prepLeft + toPickup + config.handoverSec + toDrop);
}
