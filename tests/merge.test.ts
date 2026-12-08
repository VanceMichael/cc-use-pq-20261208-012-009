import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { WarehouseDatabase, WarehouseError } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { cancelMerge, createMerge, listMerges, mergeDetail } from '../src/warehouse/merge.js';
import { binDetail, cartonDetail, shipmentSummary } from '../src/warehouse/query.js';
import { confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import { WINDOW_START } from '../src/scenario/orchard.js';
import * as scene from '../src/scenario/basketMerge.js';

const SHIP = scene.MERGE_SHIPMENT;

function checkError(code: string) {
  return (error: unknown) => error instanceof WarehouseError && error.code === code;
}

function fresh<T>(work: (db: WarehouseDatabase) => T): T {
  const db = new WarehouseDatabase(':memory:');
  try {
    registerShipment(db, scene.sharedRegistration());
    return work(db);
  } finally {
    db.close();
  }
}

function submit(db: WarehouseDatabase, packet: unknown) {
  return ingest(db, encodePacket(packet as Parameters<typeof encodePacket>[0]));
}

test('共用转运筐的两个原标签归并后只扣一份实物额度，来源全程按原标签可查', () => fresh(db => {
  const l1 = submit(db, scene.lineOneSort());
  assert.equal(l1.records, 1);
  // 归并确认之前，按 L1 原标签已经确认两箱来源。
  submit(db, scene.preMergePack());
  submit(db, scene.midMergePack());

  // 归并确认先到，L2 的旧记录尚未补传：归并单处于 pending，明确列出待确认来源。
  const pending = createMerge(db, SHIP, scene.mergeConfirmation());
  assert.equal(pending.outcome, 'pending');
  assert.equal(pending.status, 'pending');
  assert.equal(pending.remainingCount, null);
  assert.equal(pending.remainingGrams, null);
  assert.deepEqual(pending.pendingMembers, [{ deviceId: 'SORT-L2', binId: 'L2-TB07' }]);
  let detail = mergeDetail(db, SHIP, 'MG-TB07');
  assert.equal(detail.merge.status, 'pending');
  assert.deepEqual(detail.pendingMembers, [{ deviceId: 'SORT-L2', binId: 'L2-TB07' }]);
  assert.equal(detail.members.find(member => member.bin === 'L1-TB07')?.state, 'linked');
  assert.equal(detail.members.find(member => member.bin === 'L2-TB07')?.state, 'expected');

  // 待确认来源的标签尚未入账，装箱给出 BIN_PENDING 而不是静默当作空筐。
  assert.throws(() => submit(db, scene.postMergePackA()), checkError('BIN_PENDING'));
  assert.equal(db.one<{ c: number }>('SELECT count(*) AS c FROM cartons WHERE id = ?', 'BOX-POST-A')?.c, 0);

  // 同内容重复提交归并确认返回原单，不产生第二张归并。
  assert.equal(createMerge(db, SHIP, scene.mergeConfirmation()).outcome, 'duplicate');
  assert.equal(listMerges(db, SHIP, new URLSearchParams()).items.length, 1);

  // 另一台设备离线补传旧记录，到齐且核对一致，归并自动生效。
  const l2 = submit(db, scene.lineTwoSort());
  assert.equal(l2.outcome, 'accepted');
  detail = mergeDetail(db, SHIP, 'MG-TB07');
  assert.equal(detail.merge.status, 'confirmed');
  assert.equal(detail.merge.confirmed_at, WINDOW_START + 300);
  assert.equal(detail.merge.grade, 'A');
  // 生效额度 120/21600；归并前 L1 两箱已消耗 30 果 / 5400 克。
  assert.equal(detail.merge.quota_count, 120);
  assert.equal(detail.merge.quota_grams, 21600);
  assert.equal(detail.merge.remaining_count, 90);
  assert.equal(detail.merge.remaining_grams, 16200);
  assert.equal(detail.totals.consumedCount, 30);
  assert.equal(detail.totals.consumedGrams, 5400);
  assert.equal(detail.members.find(member => member.bin === 'L1-TB07')?.packet, 'SP-L1-07');
  assert.equal(detail.members.find(member => member.bin === 'L2-TB07')?.packet, 'SP-L2-07');

  // 归并后改用 L2 原标签装箱，扣的是同一份共享余额。
  submit(db, scene.postMergePackA());
  detail = mergeDetail(db, SHIP, 'MG-TB07');
  assert.equal(detail.merge.remaining_count, 60);
  assert.equal(detail.merge.remaining_grams, 10800);

  // 超额装箱被拒，错误上下文明确还能用多少；失败事务不留箱、不扣额。
  let overError: WarehouseError | undefined;
  try {
    submit(db, scene.overCapPack());
  } catch (error) {
    assert.ok(error instanceof WarehouseError);
    overError = error;
  }
  assert.equal(overError?.code, 'MERGE_BALANCE');
  assert.equal(overError?.context.mergeId, 'MG-TB07');
  assert.equal(overError?.context.availableCount, 60);
  assert.equal(overError?.context.availableGrams, 10800);
  assert.equal(db.one<{ c: number }>('SELECT count(*) AS c FROM cartons WHERE id = ?', 'BOX-OVER')?.c, 0);
  detail = mergeDetail(db, SHIP, 'MG-TB07');
  assert.equal(detail.merge.remaining_count, 60);
  assert.equal(detail.merge.remaining_grams, 10800);

  // 正好用完共享额度。
  submit(db, scene.postMergePackB());
  detail = mergeDetail(db, SHIP, 'MG-TB07');
  assert.equal(detail.merge.remaining_count, 0);
  assert.equal(detail.merge.remaining_grams, 0);

  // 共享额度为零时，即使被点名的原标签自身台账还有余额，也不能再装。
  const finalPack = {
    ...scene.postMergePackA(),
    packetId: 'PP-FINAL',
    cartons: [{
      id: 'BOX-FINAL', grade: 'A' as const, grams: 180,
      portions: [{ binId: 'L2-TB07', count: 1, grams: 180 }],
    }],
  };
  assert.throws(() => submit(db, finalPack), checkError('MERGE_BALANCE'));

  // 原标签台账保持各自的扣减轨迹，归并不改写历史份额。
  const l1Trace = binDetail(db, SHIP, 'L1-TB07');
  assert.equal(l1Trace.bin.remaining_count, 30);
  assert.equal(l1Trace.bin.remaining_grams, 5400);
  assert.equal(l1Trace.bin.merge_id, 'MG-TB07');
  assert.equal(l1Trace.bin.merge_status, 'confirmed');
  assert.deepEqual(l1Trace.portions.map(portion => portion.carton).sort(),
    ['BOX-MID', 'BOX-POST-B', 'BOX-PRE-1']);
  assert.deepEqual(l1Trace.portions.map(portion => portion.packing_digest).every(Boolean), true);
  const l2Trace = binDetail(db, SHIP, 'L2-TB07');
  assert.equal(l2Trace.bin.remaining_count, 90);
  assert.equal(l2Trace.bin.remaining_grams, 16200);
  assert.deepEqual(l2Trace.portions.map(portion => portion.carton), ['BOX-POST-A']);

  // 按箱反查：归并前已确认的 BOX-PRE-1 仍指向 L1 原标签与原分选包摘要。
  const preBox = cartonDetail(db, SHIP, 'BOX-PRE-1');
  assert.equal(preBox.portions.length, 1);
  assert.equal(preBox.portions[0]!.bin, 'L1-TB07');
  assert.equal(preBox.portions[0]!.packet, 'SP-L1-07');
  assert.equal(preBox.portions[0]!.digest, l1.digest);
  assert.equal(preBox.portions[0]!.merge_id, 'MG-TB07');
  assert.equal(preBox.portions[0]!.merge_status, 'confirmed');

  // 所有已装出份额合计恰好是一份实物额度，没有因为两个标签而重复计入。
  const totals = db.one<{ c: number; g: number }>(
    'SELECT coalesce(sum(count),0) AS c, coalesce(sum(grams),0) AS g FROM portions WHERE shipment = ?', SHIP,
  );
  assert.equal(totals?.c, 120);
  assert.equal(totals?.g, 21600);

  // 汇总同时给出原标签台账视角与归并实物视角。
  const summary = shipmentSummary(db, SHIP);
  assert.equal(summary.merges?.confirmed, 1);
  assert.equal(summary.merges?.quota_fruit, 120);
  assert.equal(summary.merges?.available_fruit, 0);
  assert.equal(summary.merges?.available_grams, 0);
  assert.equal(summary.bins?.available_fruit, 120);
  assert.equal(summary.bins?.available_grams, 21600);

  // 已生效归并不可撤销；装柜签放回执仍逐箱保留装箱包来源摘要。
  assert.throws(() => cancelMerge(db, SHIP, 'MG-TB07', { operator: 'DESK-1', at: WINDOW_START + 700 }),
    checkError('MERGE_CONFIRMED_IMMUTABLE'));
  const load = submit(db, scene.sharedLoad());
  const released = confirmRelease(db, SHIP, 'LP-MERGE', {
    digest: load.digest, seal: 'SEAL-MERGE', operator: 'GUARD-1', at: WINDOW_START + 600,
  });
  assert.equal(released.outcome, 'released');
  const receipt = decodeReceipt(issuedReceipt(db, SHIP, 'LP-MERGE'));
  assert.deepEqual(receipt.receipt.cartons.map(carton => carton.cartonId),
    ['BOX-PRE-1', 'BOX-POST-A', 'BOX-POST-B']);
  assert.ok(receipt.receipt.cartons.every(carton => /^[0-9a-f]{64}$/.test(carton.packingDigest)));
}));

test('两个标签资料冲突（同号异筐）时归并被拒绝，任何台账都不被关联', () => fresh(db => {
  submit(db, scene.sameNumberLineOne());
  submit(db, scene.sameNumberLineTwo());
  assert.throws(() => createMerge(db, SHIP, { ...scene.trapMergeConfirmation(), mergeId: 'MG-BAD-BOTH' }),
    checkError('MERGE_IDENTITY_CONFLICT'));
  assert.equal(listMerges(db, SHIP, new URLSearchParams()).items.length, 0);
  assert.equal(db.one<{ c: number }>('SELECT count(*) AS c FROM basket_merge_members')?.c, 0);
  // 两只筐的原余额完整保留。
  assert.equal(binDetail(db, SHIP, 'K07-A').bin.remaining_count, 100);
  assert.equal(binDetail(db, SHIP, 'K07-B').bin.remaining_count, 60);
  // 改用另一套额度申报同样无法把不同等级/重量的筐关联。
  assert.throws(() => createMerge(db, SHIP, {
    ...scene.trapMergeConfirmation(), mergeId: 'MG-BAD-QUOTA', quotaCount: 60, quotaGrams: 10800,
  }), checkError('MERGE_IDENTITY_CONFLICT'));
}));

test('归并待确认与补传交错：冲突补传整体回滚，撤销待确认单后旧记录可独立入账', () => fresh(db => {
  submit(db, scene.sameNumberLineOne());
  const pending = createMerge(db, SHIP, scene.trapMergeConfirmation());
  assert.equal(pending.status, 'pending');
  assert.equal(pending.pendingMembers[0]?.binId, 'K07-B');

  // 补传的 K07-B 实为另一只同号筐：核对冲突使整个分选事务回滚。
  assert.throws(() => submit(db, scene.sameNumberLineTwo()), checkError('MERGE_IDENTITY_CONFLICT'));
  assert.equal(db.one<{ c: number }>('SELECT count(*) AS c FROM packets WHERE id = ?', 'SP-K07-B')?.c, 0);
  assert.throws(() => binDetail(db, SHIP, 'K07-B'), checkError('BIN_UNKNOWN'));
  const detail = mergeDetail(db, SHIP, 'MG-K07-TRAP');
  assert.equal(detail.merge.status, 'pending');
  assert.equal(detail.members.find(member => member.bin === 'K07-B')?.state, 'expected');

  // 撤销错误的待确认归并，重复撤销返回原结果，不同经办/时间冲突。
  const canceled = cancelMerge(db, SHIP, 'MG-K07-TRAP', { operator: 'DESK-1', at: WINDOW_START + 350 });
  assert.equal(canceled.outcome, 'canceled');
  assert.equal(cancelMerge(db, SHIP, 'MG-K07-TRAP', { operator: 'DESK-1', at: WINDOW_START + 350 }).outcome,
    'duplicate');
  assert.throws(
    () => cancelMerge(db, SHIP, 'MG-K07-TRAP', { operator: 'DESK-2', at: WINDOW_START + 360 }),
    checkError('MERGE_CANCEL_CONFLICT'),
  );

  // 撤销后旧记录补传成功；同号两只筐各自独立，不存在归并关联。
  assert.equal(submit(db, scene.sameNumberLineTwo()).outcome, 'accepted');
  const list = listMerges(db, SHIP, new URLSearchParams());
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0]?.status, 'canceled');
  assert.equal(binDetail(db, SHIP, 'K07-B').bin.merge_id, null);
}));

test('归并输入的设备角色、设备归属、重复标签和重复占用都有明确结果', () => fresh(db => {
  submit(db, scene.lineOneSort());
  const base = scene.mergeConfirmation();

  assert.throws(() => createMerge(db, SHIP, {
    ...base, mergeId: 'MG-UNKNOWN-DEVICE',
    members: [{ deviceId: 'SORT-9', binId: 'L1-TB07' }, { deviceId: 'SORT-L2', binId: 'L2-TB07' }],
  }), checkError('MERGE_DEVICE_UNKNOWN'));

  assert.throws(() => createMerge(db, SHIP, {
    ...base, mergeId: 'MG-WRONG-ROLE',
    members: [{ deviceId: 'PACK-1', binId: 'L1-TB07' }, { deviceId: 'SORT-L2', binId: 'L2-TB07' }],
  }), checkError('MERGE_DEVICE_ROLE'));

  assert.throws(() => createMerge(db, SHIP, {
    ...base, mergeId: 'MG-WRONG-DEVICE',
    members: [{ deviceId: 'SORT-L2', binId: 'L1-TB07' }, { deviceId: 'SORT-L2', binId: 'L2-TB07' }],
  }), checkError('MERGE_DEVICE_MISMATCH'));

  assert.throws(() => createMerge(db, SHIP, {
    ...base, mergeId: 'MG-DUP-MEMBER',
    members: [{ deviceId: 'SORT-L1', binId: 'L1-TB07' }, { deviceId: 'SORT-L1', binId: 'L1-TB07' }],
  }), checkError('MERGE_MEMBER_DUPLICATE'));

  assert.equal(createMerge(db, SHIP, base).outcome, 'pending');
  assert.throws(() => createMerge(db, SHIP, { ...base, mergeId: 'MG-LINKED' }),
    checkError('MERGE_LABEL_LINKED'));

  assert.throws(() => mergeDetail(db, SHIP, 'MG-NOPE'), checkError('MERGE_NOT_FOUND'));
  assert.throws(() => cancelMerge(db, SHIP, 'MG-NOPE', { operator: 'DESK-1', at: WINDOW_START + 300 }),
    checkError('MERGE_NOT_FOUND'));

  const page = listMerges(db, SHIP, new URLSearchParams('limit=1'));
  assert.equal(page.items.length, 1);
  assert.equal(page.next, null);
  assert.equal(page.items[0]?.id, 'MG-TB07');
  assert.equal(page.items[0]?.pending_count, 1);
}));

test('两个标签都已入账时归并直接生效：共享余额扣除归并前双方已装份额', () => fresh(db => {
  submit(db, scene.lineOneSort());
  submit(db, scene.lineTwoSort());
  // 归并前两台线各自按原标签装了一箱（交错使用窗口），合计 50 果 / 9000 克。
  submit(db, {
    kind: 'pack' as const, shipmentId: SHIP, packetId: 'PP-PRE-A', deviceId: 'PACK-1',
    issuedAt: WINDOW_START + 200,
    cartons: [{ id: 'BOX-DA', grade: 'A' as const, grams: 3600, portions: [
      { binId: 'L1-TB07', count: 20, grams: 3600 }] }],
  });
  submit(db, {
    kind: 'pack' as const, shipmentId: SHIP, packetId: 'PP-PRE-B', deviceId: 'PACK-1',
    issuedAt: WINDOW_START + 210,
    cartons: [{ id: 'BOX-DB', grade: 'A' as const, grams: 5400, portions: [
      { binId: 'L2-TB07', count: 30, grams: 5400 }] }],
  });

  const merged = createMerge(db, SHIP, scene.mergeConfirmation());
  assert.equal(merged.outcome, 'confirmed');
  assert.equal(merged.status, 'confirmed');
  assert.equal(merged.remainingCount, 70);
  assert.equal(merged.remainingGrams, 12600);
  const detail = mergeDetail(db, SHIP, 'MG-TB07');
  assert.equal(detail.merge.confirmed_at, WINDOW_START + 300);
  assert.equal(detail.totals.consumedCount, 50);
  assert.equal(detail.totals.consumedGrams, 9000);

  // scene.overCapPack 的 70/12600 此刻恰好等于共享剩余，应被接受并用尽额度。
  assert.equal(submit(db, scene.overCapPack()).outcome, 'accepted');
  const after = mergeDetail(db, SHIP, 'MG-TB07');
  assert.equal(after.merge.remaining_count, 0);
  assert.equal(after.merge.remaining_grams, 0);

  // 全部份额合计仍只有一份实物额度。
  const totals = db.one<{ c: number; g: number }>(
    'SELECT coalesce(sum(count),0) AS c, coalesce(sum(grams),0) AS g FROM portions WHERE shipment = ?', SHIP,
  );
  assert.equal(totals?.c, 120);
  assert.equal(totals?.g, 21600);
  // 共享额度为零后，改用自身台账仍有余量的 L2 标签装箱，仍被归并额度拦截。
  assert.throws(() => submit(db, {
    kind: 'pack' as const, shipmentId: SHIP, packetId: 'PP-FINAL-2', deviceId: 'PACK-1',
    issuedAt: WINDOW_START + 470,
    cartons: [{ id: 'BOX-FINAL-2', grade: 'A' as const, grams: 180, portions: [
      { binId: 'L2-TB07', count: 1, grams: 180 }] }],
  }), checkError('MERGE_BALANCE'));
}));

test('归并前两个标签已被独立扣用超过同一实物额度时，归并拒绝并要求追查来源', () => fresh(db => {
  submit(db, scene.lineOneSort());
  submit(db, scene.lineTwoSort());
  // 按“两个标签就是两筐”的错误用法，两边各装出整筐 100/18000。
  for (const [packetId, cartonId, binId, at] of [
    ['PP-DOUBLE-A', 'BOX-X', 'L1-TB07', WINDOW_START + 200],
    ['PP-DOUBLE-B', 'BOX-Y', 'L2-TB07', WINDOW_START + 210],
  ] as const) {
    submit(db, {
      kind: 'pack' as const, shipmentId: SHIP, packetId, deviceId: 'PACK-1', issuedAt: at,
      cartons: [{ id: cartonId, grade: 'A' as const, grams: 18000, portions: [
        { binId, count: 100, grams: 18000 }] }],
    });
  }
  let error: WarehouseError | undefined;
  try {
    createMerge(db, SHIP, scene.mergeConfirmation());
  } catch (caught) {
    assert.ok(caught instanceof WarehouseError);
    error = caught;
  }
  assert.equal(error?.code, 'MERGE_OVER_CONSUMED');
  assert.equal(error?.context.consumedCount, 200);
  assert.equal(error?.context.consumedGrams, 36000);
  // 归并单没有建立；已装出的两个箱及其原标签来源仍可查。
  assert.equal(listMerges(db, SHIP, new URLSearchParams()).items.length, 0);
  assert.equal(cartonDetail(db, SHIP, 'BOX-X').portions[0]?.bin, 'L1-TB07');
  assert.equal(cartonDetail(db, SHIP, 'BOX-Y').portions[0]?.bin, 'L2-TB07');
}));

test('v1 台账文件升级到 v2 后旧数据可读且归并功能可用', () => {
  const directory = mkdtempSync(join(tmpdir(), 'citrus-merge-migration-'));
  const file = join(directory, 'legacy.sqlite3');
  const legacy = new DatabaseSync(file);
  try {
    // 完整的 v1 台账结构（归并功能加入之前的快照）。
    legacy.exec(`
      CREATE TABLE shipments (
        id TEXT PRIMARY KEY, destination TEXT NOT NULL, grades TEXT NOT NULL,
        min_cartons INTEGER NOT NULL, max_grams INTEGER NOT NULL,
        opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE devices (
        shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('sort','pack','load')),
        PRIMARY KEY (shipment, id)
      ) STRICT;
      CREATE TABLE packets (
        shipment TEXT NOT NULL REFERENCES shipments(id), id TEXT NOT NULL, device TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('sort','pack','load')), digest TEXT NOT NULL,
        issued_at INTEGER NOT NULL, rows INTEGER NOT NULL,
        PRIMARY KEY (shipment, id),
        FOREIGN KEY (shipment, device) REFERENCES devices(shipment, id)
      ) STRICT;
      CREATE TABLE bins (
        shipment TEXT NOT NULL, id TEXT NOT NULL, packet TEXT NOT NULL,
        orchard TEXT NOT NULL, grade TEXT NOT NULL CHECK (grade IN ('A','B','C')),
        count INTEGER NOT NULL, grams INTEGER NOT NULL, defects INTEGER NOT NULL,
        remaining_count INTEGER NOT NULL CHECK (remaining_count >= 0 AND remaining_count <= count),
        remaining_grams INTEGER NOT NULL CHECK (remaining_grams >= 0 AND remaining_grams <= grams),
        CHECK ((remaining_count = 0) = (remaining_grams = 0)),
        PRIMARY KEY (shipment, id),
        FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)
      ) STRICT;
      CREATE TABLE cartons (
        shipment TEXT NOT NULL, id TEXT NOT NULL, packet TEXT NOT NULL,
        grade TEXT NOT NULL CHECK (grade IN ('A','B','C')), grams INTEGER NOT NULL,
        PRIMARY KEY (shipment, id),
        FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)
      ) STRICT;
      CREATE TABLE portions (
        shipment TEXT NOT NULL, carton TEXT NOT NULL, bin TEXT NOT NULL,
        count INTEGER NOT NULL, grams INTEGER NOT NULL,
        PRIMARY KEY (shipment, carton, bin),
        FOREIGN KEY (shipment, carton) REFERENCES cartons(shipment, id),
        FOREIGN KEY (shipment, bin) REFERENCES bins(shipment, id)
      ) STRICT;
      CREATE TABLE loads (
        shipment TEXT NOT NULL, packet TEXT NOT NULL, container TEXT NOT NULL, seal TEXT NOT NULL,
        grams INTEGER NOT NULL, canceled_at INTEGER,
        PRIMARY KEY (shipment, packet),
        FOREIGN KEY (shipment, packet) REFERENCES packets(shipment, id)
      ) STRICT;
      CREATE UNIQUE INDEX current_container ON loads(container) WHERE canceled_at IS NULL;
      CREATE UNIQUE INDEX unique_seal ON loads(seal);
      CREATE TABLE slots (
        shipment TEXT NOT NULL, load TEXT NOT NULL, position INTEGER NOT NULL,
        carton TEXT NOT NULL, grams INTEGER NOT NULL,
        PRIMARY KEY (shipment, load, position),
        UNIQUE (shipment, load, carton),
        FOREIGN KEY (shipment, load) REFERENCES loads(shipment, packet),
        FOREIGN KEY (shipment, carton) REFERENCES cartons(shipment, id)
      ) STRICT;
      CREATE TABLE carton_claims (
        shipment TEXT NOT NULL, carton TEXT NOT NULL, load TEXT NOT NULL,
        PRIMARY KEY (shipment, carton),
        FOREIGN KEY (shipment, load, carton) REFERENCES slots(shipment, load, carton)
      ) STRICT;
      CREATE TABLE releases (
        shipment TEXT NOT NULL, load TEXT NOT NULL,
        operator TEXT NOT NULL, confirmed_at INTEGER NOT NULL, digest TEXT NOT NULL, body BLOB NOT NULL,
        PRIMARY KEY (shipment, load),
        FOREIGN KEY (shipment, load) REFERENCES loads(shipment, packet)
      ) STRICT;
      INSERT INTO shipments VALUES ('YD-OLD', 'MANILA', 'AB', 2, 50000, ${WINDOW_START}, ${WINDOW_START + 20000});
      INSERT INTO devices VALUES ('YD-OLD', 'SORT-1', 'sort');
      INSERT INTO devices VALUES ('YD-OLD', 'SORT-2', 'sort');
      INSERT INTO devices VALUES ('YD-OLD', 'PACK-1', 'pack');
      INSERT INTO packets VALUES ('YD-OLD', 'SP-OLD', 'SORT-1', 'sort', '${'a'.repeat(64)}', ${WINDOW_START + 100}, 1);
      INSERT INTO bins VALUES ('YD-OLD', 'BIN-OLD', 'SP-OLD', 'ORCHARD-1', 'A', 100, 18000, 1, 100, 18000);
      PRAGMA user_version = 1;
    `);
  } finally {
    legacy.close();
  }
  const db = new WarehouseDatabase(file);
  try {
    assert.equal(db.one<{ user_version: number }>('PRAGMA user_version')?.user_version, 2);
    assert.ok(db.one("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'basket_merges'"));
    assert.equal(db.all('PRAGMA foreign_key_check').length, 0);
    const oldBin = db.one<{ count: number }>('SELECT count FROM bins WHERE shipment = ? AND id = ?', 'YD-OLD', 'BIN-OLD');
    assert.equal(oldBin?.count, 100);
    const merged = createMerge(db, 'YD-OLD', {
      mergeId: 'MG-OLD', basketTag: 'K-01', operator: 'DESK-1', at: WINDOW_START + 300,
      quotaCount: 100, quotaGrams: 18000,
      members: [
        { deviceId: 'SORT-1', binId: 'BIN-OLD' },
        { deviceId: 'SORT-2', binId: 'BIN-NEW' },
      ],
    });
    assert.equal(merged.outcome, 'pending');
    assert.equal(mergeDetail(db, 'YD-OLD', 'MG-OLD').pendingMembers[0]?.binId, 'BIN-NEW');
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
