import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { createQuayServer } from '../src/service/http.js';
import { WarehouseDatabase } from '../src/warehouse/database.js';
import { encodePacket } from '../src/wire/packets.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { MAX_PACKET_BYTES } from '../src/wire/envelope.js';
import { registration, sorting, packing, loading, SHIPMENT, WINDOW_START } from '../src/scenario/orchard.js';

async function withServer(work: (base: string) => Promise<void>): Promise<void> {
  const db = new WarehouseDatabase(':memory:');
  const server = createQuayServer(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await work('http://127.0.0.1:' + address.port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    db.close();
  }
}

function binary(base: string, path: string, bytes: Buffer): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(bytes),
  });
}

function object(base: string, path: string, value: unknown): Promise<Response> {
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
}

test('端到端清单发运，离线核验服务读回冻结箱序', () => withServer(async base => {
  const registered = await object(base, '/shipments', registration());
  assert.equal(registered.status, 201);
  assert.equal((await registered.json()).id, SHIPMENT);
  const rows = [];
  for (const packet of [sorting(), packing(), loading()]) {
    const response = await binary(base, '/packets', encodePacket(packet));
    assert.equal(response.status, 201);
    rows.push(await response.json());
  }
  assert.deepEqual(rows.map(item => item.kind), ['sort', 'pack', 'load']);
  const loadPath = '/shipments/' + SHIPMENT + '/loads/LP-1';
  const payload = { digest: rows[2].digest, seal: 'SEAL-1', operator: 'GUARD-1', at: WINDOW_START + 600 };
  const release = await object(base, loadPath + '/release', payload);
  assert.equal(release.status, 201);
  const result = await release.json();
  const downloaded = await fetch(base + loadPath + '/receipt');
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('content-type'), 'application/octet-stream');
  const bytes = Buffer.from(await downloaded.arrayBuffer());
  const verified = await binary(base, '/receipts/verify', bytes);
  assert.equal(verified.status, 200);
  const read = await verified.json();
  assert.equal(read.digest, result.digest);
  assert.deepEqual(read.receipt.cartons.map((item: { cartonId: string }) => item.cartonId), ['BOX-A','BOX-B']);
  assert.deepEqual(decodeReceipt(bytes).receipt, read.receipt);
}));

test('截断包不消耗库存，检查入口也不会入账', () => withServer(async base => {
  assert.equal((await object(base, '/shipments', registration())).status, 201);
  const complete = encodePacket(sorting());
  const damaged = await binary(base, '/packets', complete.subarray(0, -2));
  assert.equal(damaged.status, 422);
  assert.equal((await damaged.json()).code, 'TRUNCATED_PACKET');
  const inspected = await binary(base, '/packets/inspect', complete);
  assert.equal(inspected.status, 200);
  assert.equal((await inspected.json()).packet.bins.length, 2);
  const dir = '/shipments/' + SHIPMENT;
  const read = async () => (await fetch(base + dir + '/bins')).json();
  assert.deepEqual((await read()).items, []);
  assert.equal((await binary(base, '/packets', complete)).status, 201);
  const bins = (await read()).items;
  assert.equal(bins.length, 2);
  assert.equal(bins[0].remaining_count, 100);
  assert.equal(bins[1].remaining_grams, 18000);
}));

test('返回方法、媒体类型、长度和查询错误后仍能继续读取服务', () => withServer(async base => {
  const wrongMethod = await fetch(base + '/packets');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  const media = await object(base, '/packets', { invalid: 'format' });
  assert.equal(media.status, 415);
  assert.equal((await media.json()).code, 'MEDIA_TYPE');
  const oversized = await new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
    const outgoing = request(base + '/packets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': MAX_PACKET_BYTES + 1 },
    }, incoming => {
      incoming.setEncoding('utf8');
      let text = '';
      incoming.on('data', value => { text += value; });
      incoming.once('error', reject);
      incoming.once('end', () => resolve({ status: incoming.statusCode, text }));
    });
    outgoing.once('error', reject);
    outgoing.end();
  });
  assert.equal(oversized.status, 413);
  assert.equal(JSON.parse(oversized.text).code, 'BODY_LIMIT');
  const query = await fetch(base + '/shipments/' + SHIPMENT + '/loads?limit=1&limit=2');
  assert.equal(query.status, 400);
  assert.equal((await query.json()).code, 'QUERY');
  const malformed = await fetch(base + '/shipments/' + SHIPMENT + '/loads?limit=1e1');
  assert.equal(malformed.status, 422);
  assert.equal((await malformed.json()).code, 'PAGE_LIMIT');
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ready');
}));

test('分块上传先读全归档，后续同一包重传仍是同一份接收', () => withServer(async base => {
  assert.equal((await object(base, '/shipments', registration())).status, 201);
  const original = encodePacket(sorting());
  const response = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const outgoing = request(base + '/packets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
    }, incoming => {
      incoming.setEncoding('utf8');
      let body = '';
      incoming.on('data', chunk => { body += chunk; });
      incoming.once('error', reject);
      incoming.once('end', () => resolve({ status: incoming.statusCode, body }));
    });
    outgoing.once('error', reject);
    for (let offset = 0; offset < original.length; offset += 7) {
      outgoing.write(original.subarray(offset, offset + 7));
    }
    outgoing.end();
  });
  assert.equal(response.status, 201);
  const resend = await binary(base, '/packets', original);
  assert.equal(resend.status, 200);
  const after = await resend.json();
  assert.equal(after.outcome, 'duplicate');
  assert.equal(after.digest, JSON.parse(response.body).digest);
}));

