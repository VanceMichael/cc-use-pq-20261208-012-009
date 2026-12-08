import assert from 'node:assert/strict';
import test from 'node:test';
import { WarehouseDatabase, WarehouseError } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { cartonDetail, listShipment, shipmentSummary, loadDetail } from '../src/warehouse/query.js';
import { cancelLoad, confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import { loading, packing, registration, SHIPMENT, sorting, WINDOW_START } from '../src/scenario/orchard.js';

function checkError(code: string) {
  return (error: unknown) => error instanceof WarehouseError && error.code === code;
}

function fresh<T>(work: (db: WarehouseDatabase) => T): T {
  const db = new WarehouseDatabase(':memory:');
  try {
    registerShipment(db, registration());
    return work(db);
  } finally {
    db.close();
  }
}

function submit(db: WarehouseDatabase, packet: unknown) {
  return ingest(db, encodePacket(packet));
}

function balances(db: WarehouseDatabase) {
  return db.all<{ id: string; count: number; grams: number }>('SELECT id, remaining_count AS count, remaining_grams AS grams FROM bins WHERE shipment=? ORDER BY id', SHIPMENT).map(row => ({ ...row }));
}

function preload(db: WarehouseDatabase) {
  submit(db, sorting());
  submit(db, packing());
  return submit(db, loading());
}

test('分选、装箱、装柜、签发和核验用同一组原始证据', () => fresh(db => {
  const sort = submit(db, sorting());
  const pack = submit(db, packing());
  const load = submit(db, loading());
  assert.equal(sort.records, 2);
  assert.equal(pack.records, 2);
  assert.equal(load.records, 2);
  assert.deepEqual(balances(db), [
    { id: 'BIN-A', count: 80, grams: 14400 },
    { id: 'BIN-B', count: 80, grams: 14400 },
  ]);
  assert.equal(cartonDetail(db, SHIPMENT, 'BOX-A').portions.length, 1);
  assert.equal(loadDetail(db, SHIPMENT, 'LP-1').load.digest, load.digest);
  assert.equal(loadDetail(db, SHIPMENT, 'LP-1').slots.length, 2);
  const request = { digest: load.digest, seal: 'SEAL-1', operator: 'GUARD-1', at: WINDOW_START + 400 };
  const issued = confirmRelease(db, SHIPMENT, 'LP-1', request);
  assert.equal(issued.outcome, 'released');
  const bytes = issuedReceipt(db, SHIPMENT, 'LP-1');
  const { receipt, digest } = decodeReceipt(bytes);
  assert.equal(digest, issued.digest);
  assert.equal(receipt.loadDigest, load.digest);
  assert.equal(receipt.grams, 7200);
  assert.ok(receipt.cartons.every(carton => carton.packingDigest === pack.digest));
  assert.equal(confirmRelease(db, SHIPMENT, 'LP-1', request).outcome, 'duplicate');
  assert.ok(issuedReceipt(db, SHIPMENT, 'LP-1').equals(bytes));
}));

test('包号重投保持同一库存和凭据，内容不同时明确拒绝', () => fresh(db => {
  const packet = sorting();
  const first = submit(db, packet);
  assert.equal(submit(db, packet).digest, first.digest);
  assert.equal(submit(db, packet).outcome, 'duplicate');
  packet.bins[0].orchard = 'ORCHARD-3';
  assert.throws(() => submit(db, packet), checkError('PACKET_ID_CONFLICT'));
  assert.equal(listShipment(db, SHIPMENT, 'packets', new URLSearchParams()).items.length, 1);
  assert.equal(db.one<{ orchard: string }>('SELECT orchard FROM bins WHERE id=?', 'BIN-A')?.orchard, 'ORCHARD-1');
  assert.deepEqual(balances(db), [
    { id: 'BIN-A', count: 100, grams: 18000 },
    { id: 'BIN-B', count: 100, grams: 18000 },
  ]);
}));

test('装箱前序资料缺失时回滚，补交分选后允许原包重投', () => fresh(db => {
  const bytes = encodePacket(packing());
  assert.throws(() => ingest(db, bytes), checkError('BIN_PENDING'));
  assert.equal(listShipment(db, SHIPMENT, 'packets', new URLSearchParams()).items.length, 0);
  submit(db, sorting());
  assert.equal(ingest(db, bytes).outcome, 'accepted');
  assert.equal(ingest(db, bytes).outcome, 'duplicate');
  assert.equal(cartonDetail(db, SHIPMENT, 'BOX-B').portions.length, 1);
  assert.deepEqual(balances(db).map(value => value.count), [80, 80]);
}));

test('同一装箱包后记录失败时，前记录扣减与包回执一起回滚', () => fresh(db => {
  submit(db, sorting());
  const source = packing();
  const invalid = {
    ...source,
    cartons: [source.cartons[0], { ...source.cartons[1], portions: [{ binId: 'BIN-B', count: 110, grams: 3600 }] }],
  };
  assert.throws(() => submit(db, invalid), checkError('BIN_BALANCE'));
  assert.equal(listShipment(db, SHIPMENT, 'cartons', new URLSearchParams()).items.length, 0);
  assert.deepEqual(balances(db).map(value => value.count), [100, 100]);
  assert.equal(submit(db, source).outcome, 'accepted');
  assert.deepEqual(balances(db).map(value => value.count), [80, 80]);
}));

test('分选等级、果重和登记设备的独立规则均有明确结果', () => fresh(db => {
  const source = sorting();
  assert.throws(() => submit(db, { ...source, deviceId: 'PACK-1' }), checkError('DEVICE_ROLE'));
  assert.throws(() => submit(db, { ...source, issuedAt: WINDOW_START - 1 }), checkError('OUTSIDE_WINDOW'));
  for (const [change, code] of [
    [{ defects: 101 }, 'DEFECT_COUNT'],
    [{ grade: 'B' as const }, 'BIN_GRADE'],
    [{ grams: 4400 }, 'FRUIT_MASS'],
  ] as const) {
    const broken = { ...source, bins: [{ ...source.bins[0], ...change }, source.bins[1]] };
    assert.throws(() => submit(db, broken), checkError(code));
    assert.equal(balances(db).length, 0);
  }
  assert.equal(submit(db, source).records, 2);
}));

test('只按合法等级、源时间和实称质量装箱', () => fresh(db => {
  submit(db, sorting());
  const source = packing();
  const box = source.cartons[0];
  const invalidCases = [
    [{ ...source, issuedAt: WINDOW_START + 50 }, 'SOURCE_TIME'],
    [{ ...source, cartons: [{ ...box, grade: 'B' as const }] }, 'CARTON_GRADE'],
    [{ ...source, cartons: [{ ...box, grams: box.grams + 76 }] }, 'CARTON_SCALE'],
    [{ ...source, cartons: [{
      ...box, portions: [
        { binId: 'BIN-A', count: 10, grams: 1800 }, { binId: 'BIN-A', count: 10, grams: 1800 },
      ],
    }] }, 'PORTION_DUPLICATE'],
  ] as const;
  for (const [entry, code] of invalidCases) {
    assert.throws(() => submit(db, entry), checkError(code));
    assert.equal(listShipment(db, SHIPMENT, 'cartons', new URLSearchParams()).items.length, 0);
    assert.deepEqual(balances(db).map(value => value.count), [100, 100]);
  }
  assert.equal(submit(db, source).outcome, 'accepted');
}));

test('柜位顺序和称量错误不会留下部分占用', () => fresh(db => {
  submit(db, sorting());
  submit(db, packing());
  const source = loading();
  const duplicate = { ...source, slots: [source.slots[0], { ...source.slots[0], position: 2 }] };
  const mismatch = {
    ...source, slots: [{ ...source.slots[0], grams: 3500 }, { ...source.slots[1], grams: 3700 }],
  };
  assert.throws(() => submit(db, { ...source, grams: 7201 }), checkError('LOAD_TOTAL'));
  assert.throws(() => submit(db, duplicate), checkError('SLOT_ORDER'));
  assert.throws(() => submit(db, mismatch), checkError('SLOT_WEIGHT'));
  assert.equal(db.all('SELECT * FROM carton_claims').length, 0);
  assert.equal(submit(db, source).outcome, 'accepted');
  assert.equal(db.all('SELECT * FROM carton_claims').length, 2);
}));

test('撤柜只能凭已知柜包办理，释放占用而不回收作废封签', () => fresh(db => {
  const first = preload(db);
  const next = { ...loading(), packetId: 'LP-2', containerId: 'CONT-2', seal: 'SEAL-2' };
  const check = { digest: first.digest, seal: 'SEAL-1', at: WINDOW_START + 450 };
  assert.throws(() => submit(db, next), checkError('CARTON_CLAIMED'));
  assert.throws(() => cancelLoad(db, SHIPMENT, 'LP-1', { ...check, seal: 'OTHER' }), checkError('LOAD_EVIDENCE'));
  assert.equal(cancelLoad(db, SHIPMENT, 'LP-1', check).outcome, 'canceled');
  assert.equal(cancelLoad(db, SHIPMENT, 'LP-1', check).outcome, 'duplicate');
  assert.throws(() => submit(db, { ...next, seal: 'SEAL-1' }), checkError('SEAL_USED'));
  assert.equal(submit(db, next).outcome, 'accepted');
  assert.equal(loadDetail(db, SHIPMENT, 'LP-1').load.canceled_at, check.at);
  assert.equal(loadDetail(db, SHIPMENT, 'LP-2').load.canceled_at, null);
}));

test('签放不接受错误凭据、早于装柜的时刻或更换经办人', () => fresh(db => {
  const load = preload(db);
  const base = { digest: load.digest, seal: 'SEAL-1', operator: 'GUARD-1', at: WINDOW_START + 400 };
  assert.throws(() => confirmRelease(db, SHIPMENT, 'LP-1', { ...base, digest: 'a'.repeat(64) }), checkError('LOAD_EVIDENCE'));
  assert.throws(() => confirmRelease(db, SHIPMENT, 'LP-1', { ...base, at: WINDOW_START + 100 }), checkError('CONFIRMATION_TIME'));
  assert.throws(() => issuedReceipt(db, SHIPMENT, 'LP-1'), checkError('RECEIPT_PENDING'));
  assert.equal(confirmRelease(db, SHIPMENT, 'LP-1', base).outcome, 'released');
  assert.throws(() => cancelLoad(db, SHIPMENT, 'LP-1', base), checkError('ALREADY_RELEASED'));
  assert.throws(() => confirmRelease(db, SHIPMENT, 'LP-1', { ...base, operator: 'GUARD-2' }), checkError('RELEASE_CONFLICT'));
  assert.equal(loadDetail(db, SHIPMENT, 'LP-1').load.released_at, base.at);
}));

test('仓储查询按区段返回稳定分页，不混入另一批次记录', () => fresh(db => {
  preload(db);
  registerShipment(db, { ...registration(), id: 'SHIP-2' });
  submit(db, { ...sorting(), shipmentId: 'SHIP-2' });
  const first = listShipment(db, SHIPMENT, 'bins', new URLSearchParams('limit=1'));
  assert.equal(first.next, 'BIN-A');
  assert.equal(first.items.length, 1);
  const next = listShipment(db, SHIPMENT, 'bins', new URLSearchParams('after=' + first.next));
  assert.equal(next.next, null);
  assert.deepEqual(next.items.map(row => row.id), ['BIN-B']);
  assert.equal(shipmentSummary(db, 'SHIP-2').shipment.id, 'SHIP-2');
  assert.equal(listShipment(db, 'SHIP-2', 'cartons', new URLSearchParams()).items.length, 0);
  assert.throws(() => cartonDetail(db, 'SHIP-2', 'BOX-A'), checkError('CARTON_UNKNOWN'));
}));

