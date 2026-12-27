import { app } from './app.js';
import { seedAdmin, seedDemoUsers } from './auth.js';
import { config } from './config.js';
import { startWorker } from './dispatch.js';
import { redis, subscriber } from './redis.js';

await seedAdmin();
await seedDemoUsers();
const stopWorker = startWorker();
const server = app.listen(config.port, () => console.log(`Tomato Live on port ${config.port}`));

async function shutdown() {
  server.close();
  await stopWorker();
  server.closeAllConnections(); // tracking streams never end by themselves
  redis.disconnect();
  subscriber.disconnect();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
