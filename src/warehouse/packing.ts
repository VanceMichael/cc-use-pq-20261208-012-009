import type { Grade, PackPacket, SortPacket } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import { debitConfirmedMerge, findConfirmedMerge, linkSortPacket } from './merge.js';

const SCALE_TOLERANCE_GRAMS = 75;
const MIN_FRUIT_GRAMS = 45;
const MAX_FRUIT_GRAMS = 550;

type BinBalance = {
  grade: Grade;
  remaining_count: number;
  remaining_grams: number;
  issued_at: number;
};

function gradeFor(defects: number, count: number): Grade {
  if (defects * 100 <= count * 2) {
    return 'A';
  }
  return defects * 100 <= count * 8 ? 'B' : 'C';
}

function fruitMass(count: number, grams: number, context: Record<string, string | number>): void {
  if (grams < count * MIN_FRUIT_GRAMS || grams > count * MAX_FRUIT_GRAMS) {
    throw new WarehouseError('FRUIT_MASS', '果重和果数的组合超出分选或分装范围', context, 422);
  }
}

export function recordSort(db: WarehouseDatabase, packet: SortPacket): void {
  const { shipmentId, packetId } = packet;
  const existing = db.sql.prepare('SELECT 1 FROM bins WHERE shipment = ? AND id = ?');
  const insert = db.sql.prepare(`
    INSERT INTO bins (shipment, id, packet, orchard, grade, count, grams, defects, remaining_count, remaining_grams)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const bin of packet.bins) {
    const context = { binId: bin.id };
    if (existing.get(shipmentId, bin.id)) {
      throw new WarehouseError('BIN_EXISTS', '同批次的分选筐编号已存在', context);
    }
    if (bin.defects > bin.count) {
      throw new WarehouseError('DEFECT_COUNT', '瑕疵果数超出筐内总果数', context, 422);
    }
    const expected = gradeFor(bin.defects, bin.count);
    if (bin.grade !== expected) {
      throw new WarehouseError('BIN_GRADE', '分选等级与瑕疵比例不符', { ...context, expected }, 422);
    }
    fruitMass(bin.count, bin.grams, context);
    insert.run(shipmentId, bin.id, packetId, bin.orchard, bin.grade, bin.count,
      bin.grams, bin.defects, bin.count, bin.grams);
  }
  // 补传的旧标签可能正好到齐一张待确认的筐归并单；核对一致后归并才生效。
  linkSortPacket(db, shipmentId, packet);
}

export function recordCartons(db: WarehouseDatabase, packet: PackPacket): void {
  const { shipmentId, packetId } = packet;
  const existing = db.sql.prepare('SELECT 1 FROM cartons WHERE shipment = ? AND id = ?');
  const selectBin = db.sql.prepare(`
    SELECT b.grade, b.remaining_count, b.remaining_grams, p.issued_at
    FROM bins b JOIN packets p ON p.shipment = b.shipment AND p.id = b.packet
    WHERE b.shipment = ? AND b.id = ?
  `);
  const insertCarton = db.sql.prepare(
    'INSERT INTO cartons (shipment, id, packet, grade, grams) VALUES (?, ?, ?, ?, ?)',
  );
  const debit = db.sql.prepare(
    'UPDATE bins SET remaining_count = ?, remaining_grams = ? WHERE shipment = ? AND id = ?',
  );
  const insertPortion = db.sql.prepare(
    'INSERT INTO portions (shipment, carton, bin, count, grams) VALUES (?, ?, ?, ?, ?)',
  );
  for (const carton of packet.cartons) {
    if (existing.get(shipmentId, carton.id)) {
      throw new WarehouseError('CARTON_EXISTS', '同批次的装箱编号已存在', { cartonId: carton.id });
    }
    const suppliedGrams = carton.portions.reduce((sum, item) => sum + item.grams, 0);
    if (Math.abs(suppliedGrams - carton.grams) > SCALE_TOLERANCE_GRAMS) {
      throw new WarehouseError('CARTON_SCALE', '装箱净重与来源份额的重量差超过秤差允许值', {
        cartonId: carton.id,
        suppliedGrams,
        measuredGrams: carton.grams,
      }, 422);
    }
    insertCarton.run(shipmentId, carton.id, packetId, carton.grade, carton.grams);
    const seen = new Set<string>();
    for (const portion of carton.portions) {
      const context = { cartonId: carton.id, binId: portion.binId };
      if (seen.has(portion.binId)) {
        throw new WarehouseError('PORTION_DUPLICATE', '同一箱应合并来自同一筐的份额', context, 422);
      }
      seen.add(portion.binId);
      const bin = selectBin.get(shipmentId, portion.binId) as BinBalance | undefined;
      if (!bin) {
        throw new WarehouseError('BIN_PENDING', '装箱所需的分选筐尚未入账，可以补交后重投', context);
      }
      if (bin.issued_at > packet.issuedAt) {
        throw new WarehouseError('SOURCE_TIME', '筐的分选时间晚于装箱时间', context, 422);
      }
      if (bin.grade !== carton.grade) {
        throw new WarehouseError('CARTON_GRADE', '同箱来源筐的等级须与标称等级相同', context, 422);
      }
      const count = bin.remaining_count - portion.count;
      const grams = bin.remaining_grams - portion.grams;
      if (count < 0 || grams < 0 || (count === 0) !== (grams === 0)) {
        throw new WarehouseError('BIN_BALANCE', '装箱扣减将超出可用份额或留下无果数的重量', {
          ...context,
          availableCount: bin.remaining_count,
          availableGrams: bin.remaining_grams,
        });
      }
      fruitMass(portion.count, portion.grams, context);
      fruitMass(count, grams, context);
      // 原标签若已核对归并到同一份实物筐额度，装箱还要占用归并组的唯一余额；
      // 份额行仍记录原标签编号，保证按原标签可追查来源。
      let mergeBalance = findConfirmedMerge(db, shipmentId, portion.binId);
      if (mergeBalance) {
        mergeBalance = debitConfirmedMerge(db, shipmentId, mergeBalance, portion.count, portion.grams);
      }
      debit.run(count, grams, shipmentId, portion.binId);
      insertPortion.run(shipmentId, carton.id, portion.binId, portion.count, portion.grams);
    }
  }
}
