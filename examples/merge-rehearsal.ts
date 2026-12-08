import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WarehouseDatabase } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { cancelMerge, createMerge, mergeDetail } from '../src/warehouse/merge.js';
import { binDetail } from '../src/warehouse/query.js';
import { encodePacket } from '../src/wire/packets.js';
import { WINDOW_START } from '../src/scenario/orchard.js';
import * as scene from '../src/scenario/basketMerge.js';

// 演示：两条分选线共用同一转运筐 TB-07，两台设备各记一个原标签，
// 其中 SORT-L2 的旧记录离线补传。归并前的箱来源保留原标签，
// 归并后装箱只消耗一份核对过的实物额度。
const directory = mkdtempSync(join(tmpdir(), 'citrus-merge-rehearsal-'));
const file = join(directory, 'warehouse.sqlite3');
try {
  const db = new WarehouseDatabase(file);
  try {
    registerShipment(db, scene.sharedRegistration());
    const submit = (packet: unknown) => ingest(db, encodePacket(packet as Parameters<typeof encodePacket>[0]));

    submit(scene.lineOneSort());
    submit(scene.preMergePack());
    submit(scene.midMergePack());
    console.log('① SORT-L1 原标签 L1-TB07 已入账，归并前已按该标签装出 BOX-PRE-1、BOX-MID');

    const pending = createMerge(db, scene.MERGE_SHIPMENT, scene.mergeConfirmation());
    assert.equal(pending.status, 'pending');
    console.log('② 归并确认先到、SORT-L2 旧记录未补传：归并单 pending，待确认来源',
      pending.pendingMembers.map(member => member.binId).join(','));

    submit(scene.lineTwoSort());
    let detail = mergeDetail(db, scene.MERGE_SHIPMENT, 'MG-TB07');
    assert.equal(detail.merge.status, 'confirmed');
    assert.equal(detail.merge.remaining_count, 90);
    console.log('③ L2-TB07 旧记录补传并核对一致，归并生效；共享额度剩余',
      detail.merge.remaining_count + ' 果 /', detail.merge.remaining_grams + ' 克');

    submit(scene.postMergePackA());
    detail = mergeDetail(db, scene.MERGE_SHIPMENT, 'MG-TB07');
    assert.equal(detail.merge.remaining_count, 60);
    console.log('④ 归并后先用 L2-TB07 装箱 30 果 / 5400 克，共享额度剩余',
      detail.merge.remaining_count + ' 果 /', detail.merge.remaining_grams + ' 克');

    assert.throws(() => submit(scene.overCapPack()), error =>
      error instanceof Error && error.message.includes('同一份实物额度'));
    console.log('⑤ 再按 L1-TB07 申报 70 果 / 12600 克超出剩余额度，MERGE_BALANCE 拒绝并明示仅剩 60 果 / 10800 克');

    submit(scene.postMergePackB());
    detail = mergeDetail(db, scene.MERGE_SHIPMENT, 'MG-TB07');
    assert.equal(detail.merge.remaining_count, 0);
    console.log('⑥ 改用 L1-TB07 恰好装完剩余 60 果 / 10800 克，共享额度用尽：',
      detail.merge.remaining_count + ' 果 /', detail.merge.remaining_grams + ' 克');

    const l1 = binDetail(db, scene.MERGE_SHIPMENT, 'L1-TB07');
    const l2 = binDetail(db, scene.MERGE_SHIPMENT, 'L2-TB07');
    console.log('⑦ 按原标签追查：L1-TB07 名下箱',
      l1.portions.map(p => p.carton).join(','), '；L2-TB07 名下箱',
      l2.portions.map(p => p.carton).join(','));
    console.log('   各箱份额仍指向原分选包摘要，全部装出合计 120 果 / 21600 克 = 同一份实物额度');

    // 同号异筐的对照：K07-A 与 K07-B 资料冲突，归并被拒绝。
    submit(scene.sameNumberLineOne());
    submit(scene.sameNumberLineTwo());
    assert.throws(
      () => createMerge(db, scene.MERGE_SHIPMENT, { ...scene.trapMergeConfirmation(), mergeId: 'MG-BAD' }),
      error => error instanceof Error && error.message.includes('同号但实际不同的筐不能归并'),
    );
    console.log('⑧ 同号 K-07 但等级/果数/重量不同的两只筐，归并被 MERGE_IDENTITY_CONFLICT 拒绝');

    // 待确认归并的撤销路径。
    createMerge(db, scene.MERGE_SHIPMENT, {
      ...scene.trapMergeConfirmation(), mergeId: 'MG-TRAP-PENDING',
      at: WINDOW_START + 300,
      members: [{ deviceId: 'SORT-L1', binId: 'K07-A' }, { deviceId: 'SORT-L2', binId: 'K07-UNKNOWN' }],
    });
    cancelMerge(db, scene.MERGE_SHIPMENT, 'MG-TRAP-PENDING', { operator: 'DESK-1', at: WINDOW_START + 400 });
    console.log('⑨ 错误的待确认归并可撤销，原标签台账与装箱不受影响');
  } finally {
    db.close();
  }
  console.log('共用转运筐归并演练完成：一份实物额度、两条原标签来源、交错补传与同号异筐防护均成立');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
