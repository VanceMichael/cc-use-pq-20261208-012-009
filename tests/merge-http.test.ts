import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createQuayServer } from '../src/service/http.js';
import { WarehouseDatabase } from '../src/warehouse/database.js';
import { encodePacket } from '../src/wire/packets.js';
import { WINDOW_START } from '../src/scenario/orchard.js';
import * as scene from '../src/scenario/basketMerge.js';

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

function json(base: string, path: string, value: unknown, method: 'GET' | 'POST' = 'POST'): Promise<Response> {
  if (method === 'GET') {
    return fetch(base + path, { method: 'GET' });
  }
  return fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
}

test('HTTP 归并流程：待确认、补传激活、共享额度扣减与原标签追查', () => withServer(async base => {
  const dir = '/shipments/' + scene.MERGE_SHIPMENT;
  const registered = await json(base, '/shipments', scene.sharedRegistration());
  assert.equal(registered.status, 201);

  // 原标签 L1 先入账，并在归并前装出两箱。
  assert.equal((await binary(base, '/packets', encodePacket(scene.lineOneSort()))).status, 201);
  assert.equal((await binary(base, '/packets', encodePacket(scene.preMergePack()))).status, 201);
  assert.equal((await binary(base, '/packets', encodePacket(scene.midMergePack()))).status, 201);

  // 归并确认时 L2 尚未补传：201 + pending，响应明确待确认来源。
  const created = await json(base, dir + '/merges', scene.mergeConfirmation());
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.outcome, 'pending');
  assert.deepEqual(createdBody.pendingMembers, [{ deviceId: 'SORT-L2', binId: 'L2-TB07' }]);

  const list = await json(base, dir + '/merges', undefined, 'GET');
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.equal(listBody.items.length, 1);
  assert.equal(listBody.items[0].status, 'pending');
  assert.equal(listBody.items[0].pending_count, 1);

  const pendingDetail = await (await fetch(base + dir + '/merges/MG-TB07')).json();
  assert.equal(pendingDetail.merge.status, 'pending');
  assert.equal(pendingDetail.pendingMembers[0].binId, 'L2-TB07');

  // 按原标签追查：L1 已有归并前的两箱来源。
  const l1Trace = await (await fetch(base + dir + '/bins/L1-TB07')).json();
  assert.equal(l1Trace.bin.merge_id, 'MG-TB07');
  assert.equal(l1Trace.bin.merge_status, 'pending');
  assert.deepEqual(l1Trace.portions.map((item: { carton: string }) => item.carton),
    ['BOX-MID', 'BOX-PRE-1']);

  // 不存在的标签返回 404 BIN_UNKNOWN。
  const missingBin = await fetch(base + dir + '/bins/NO-LABEL');
  assert.equal(missingBin.status, 404);
  assert.equal((await missingBin.json()).code, 'BIN_UNKNOWN');

  // L2 旧记录离线补传，归并自动激活：额度 120/21600，归并前已消耗 30/5400。
  const l2Upload = await binary(base, '/packets', encodePacket(scene.lineTwoSort()));
  assert.equal(l2Upload.status, 201);
  const confirmed = await (await fetch(base + dir + '/merges/MG-TB07')).json();
  assert.equal(confirmed.merge.status, 'confirmed');
  assert.equal(confirmed.merge.remaining_count, 90);
  assert.equal(confirmed.merge.remaining_grams, 16200);

  // 归并后用 L2 标签装箱 30/5400，共享余额剩 60/10800。
  const packA = await binary(base, '/packets', encodePacket(scene.postMergePackA()));
  assert.equal(packA.status, 201);
  const afterA = await (await fetch(base + dir + '/merges/MG-TB07')).json();
  assert.equal(afterA.merge.remaining_count, 60);
  assert.equal(afterA.merge.remaining_grams, 10800);

  // 超额装箱经 HTTP 返回 409 与剩余额度上下文。
  const over = await binary(base, '/packets', encodePacket(scene.overCapPack()));
  assert.equal(over.status, 409);
  const overBody = await over.json();
  assert.equal(overBody.code, 'MERGE_BALANCE');
  assert.equal(overBody.detail.availableCount, 60);
  assert.equal(overBody.detail.availableGrams, 10800);

  // 原标签追查能看到归并后按该标签装出的份额与装箱包摘要。
  const l2Trace = await (await fetch(base + dir + '/bins/L2-TB07')).json();
  assert.deepEqual(l2Trace.portions.map((item: { carton: string }) => item.carton), ['BOX-POST-A']);
  assert.match(l2Trace.portions[0].packing_digest, /^[0-9a-f]{64}$/);

  // 已生效归并不能撤销；未知归并单 404；错误方法 405；查询参数校验。
  const cancelConfirmed = await json(base, dir + '/merges/MG-TB07/cancel', {
    operator: 'DESK-1', at: WINDOW_START + 700,
  });
  assert.equal(cancelConfirmed.status, 409);
  assert.equal((await cancelConfirmed.json()).code, 'MERGE_CONFIRMED_IMMUTABLE');

  const unknown = await fetch(base + dir + '/merges/MG-NOPE');
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).code, 'MERGE_NOT_FOUND');

  const wrongMethod = await fetch(base + dir + '/merges/MG-TB07/cancel');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');

  const badLimit = await fetch(base + dir + '/merges?limit=0');
  assert.equal(badLimit.status, 422);
  assert.equal((await badLimit.json()).code, 'PAGE_LIMIT');
  const badQuery = await fetch(base + dir + '/merges?foo=1');
  assert.equal(badQuery.status, 400);
  assert.equal((await badQuery.json()).code, 'QUERY');

  // 同内容重发归并确认返回 200 duplicate。
  const resend = await json(base, dir + '/merges', scene.mergeConfirmation());
  assert.equal(resend.status, 200);
  assert.equal((await resend.json()).outcome, 'duplicate');
}));

test('HTTP 同号异筐归并被拒后服务继续可用，错误不留下归并单', () => withServer(async base => {
  const dir = '/shipments/' + scene.MERGE_SHIPMENT;
  await json(base, '/shipments', scene.sharedRegistration());
  await binary(base, '/packets', encodePacket(scene.sameNumberLineOne()));
  await binary(base, '/packets', encodePacket(scene.sameNumberLineTwo()));
  const rejected = await json(base, dir + '/merges',
    { ...scene.trapMergeConfirmation(), mergeId: 'MG-BAD' });
  assert.equal(rejected.status, 422);
  assert.equal((await rejected.json()).code, 'MERGE_IDENTITY_CONFLICT');
  const list = await (await fetch(base + dir + '/merges')).json();
  assert.equal(list.items.length, 0);
  // 两个原标签仍可正常查询。
  const a = await fetch(base + dir + '/bins/K07-A');
  assert.equal(a.status, 200);
  const b = await fetch(base + dir + '/bins/K07-B');
  assert.equal(b.status, 200);
}));
