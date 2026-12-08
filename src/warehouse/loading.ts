import type { Grade, LoadPacket } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import type { Shipment } from './intake.js';

type PackedCarton = { grade: Grade; grams: number; issued_at: number };

export type Manifest = {
  shipment: string;
  packet: string;
  container: string;
  seal: string;
  grams: number;
  canceled_at: number | null;
  digest: string;
  issued_at: number;
  released_at: number | null;
};

export function requireManifest(db: WarehouseDatabase, shipmentId: string, loadId: string): Manifest {
  const load = db.one<Manifest>(`
    SELECT l.*, p.digest, p.issued_at, r.confirmed_at AS released_at
    FROM loads l JOIN packets p ON p.shipment = l.shipment AND p.id = l.packet
    LEFT JOIN releases r ON r.shipment = l.shipment AND r.load = l.packet
    WHERE l.shipment = ? AND l.packet = ?
  `, shipmentId, loadId);
  if (!load) {
    throw new WarehouseError('LOAD_UNKNOWN', '装柜交接尚未入账', { shipmentId, loadId }, 404);
  }
  return load;
}

export function recordLoad(db: WarehouseDatabase, shipment: Shipment, packet: LoadPacket): void {
  const { shipmentId, packetId, containerId, seal, slots } = packet;
  const context = { loadId: packetId };
  if (slots.length < shipment.min_cartons || packet.grams > shipment.max_grams) {
    throw new WarehouseError('LOAD_CAPACITY', '柜内箱数或重量越过批次装载边界', context, 422);
  }
  if (slots.reduce((sum, slot) => sum + slot.grams, 0) !== packet.grams) {
    throw new WarehouseError('LOAD_TOTAL', '柜清单总重与逐箱申报重量之和不符', context, 422);
  }
  if (db.one('SELECT 1 FROM loads WHERE container = ? AND canceled_at IS NULL', containerId)) {
    throw new WarehouseError('CONTAINER_CLAIMED', '柜号已有未撤销的装柜记录', { containerId });
  }
  if (db.one('SELECT 1 FROM loads WHERE seal = ?', seal)) {
    throw new WarehouseError('SEAL_USED', '封签号已用于此前的装柜申报', { seal });
  }
  db.sql.prepare('INSERT INTO loads (shipment, packet, container, seal, grams) VALUES (?, ?, ?, ?, ?)')
    .run(shipmentId, packetId, containerId, seal, packet.grams);
  const selectCarton = db.sql.prepare(`
    SELECT c.grade, c.grams, p.issued_at
    FROM cartons c JOIN packets p ON p.shipment = c.shipment AND p.id = c.packet
    WHERE c.shipment = ? AND c.id = ?
  `);
  const findClaim = db.sql.prepare('SELECT load FROM carton_claims WHERE shipment = ? AND carton = ?');
  const insertSlot = db.sql.prepare(
    'INSERT INTO slots (shipment, load, position, carton, grams) VALUES (?, ?, ?, ?, ?)',
  );
  const claimCarton = db.sql.prepare('INSERT INTO carton_claims (shipment, carton, load) VALUES (?, ?, ?)');
  const seen = new Set<string>();
  for (const [index, slot] of slots.entries()) {
    const slotContext = { ...context, position: slot.position, cartonId: slot.cartonId };
    if (slot.position !== index + 1 || seen.has(slot.cartonId)) {
      throw new WarehouseError('SLOT_ORDER', '排位须按 1 起连续递增且同箱不能重列', slotContext, 422);
    }
    seen.add(slot.cartonId);
    const carton = selectCarton.get(shipmentId, slot.cartonId) as PackedCarton | undefined;
    if (!carton) {
      throw new WarehouseError('CARTON_PENDING', '装柜所需的箱尚未入账，可以补交后重投', slotContext);
    }
    if (carton.issued_at > packet.issuedAt) {
      throw new WarehouseError('SOURCE_TIME', '箱的装箱时间晚于装柜时间', slotContext, 422);
    }
    if (!shipment.grades.includes(carton.grade)) {
      throw new WarehouseError('DESTINATION_GRADE', '该箱等级超出目的地接收范围', slotContext, 422);
    }
    if (carton.grams !== slot.grams) {
      throw new WarehouseError('SLOT_WEIGHT', '装柜扫码重量与装箱记录不符', slotContext, 422);
    }
    const claim = findClaim.get(shipmentId, slot.cartonId) as { load: string } | undefined;
    if (claim) {
      throw new WarehouseError('CARTON_CLAIMED', '该箱已由另一柜占用', { ...slotContext, activeLoad: claim.load });
    }
    insertSlot.run(shipmentId, packetId, slot.position, slot.cartonId, slot.grams);
    claimCarton.run(shipmentId, slot.cartonId, packetId);
  }
}
