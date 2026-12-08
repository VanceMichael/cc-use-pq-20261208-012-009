import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { WarehouseDatabase } from './warehouse/database.js';
import { createQuayServer } from './service/http.js';

const portText = process.env.PORT ?? '4176';
const port = Number(portText);
if (!/^[0-9]{1,5}$/.test(portText) || port > 65535) {
  throw new Error('PORT 须为 0 至 65535 的整数');
}
const filename = resolve(process.env.CITRUS_QUAY_DB ?? 'citrus-quay.sqlite3');
mkdirSync(dirname(filename), { recursive: true });
const db = new WarehouseDatabase(filename);
const server = createQuayServer(db);
server.once('error', error => {
  db.close();
  console.error(error.message);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') {
    console.log('柑橘装柜交接台监听 127.0.0.1:' + address.port);
  }
});
function stop(): void {
  server.close(() => db.close());
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

