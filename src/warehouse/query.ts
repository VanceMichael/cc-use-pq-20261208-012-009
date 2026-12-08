import { identifier, quantity } from '../wire/fields.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import { requireShipment } from './intake.js';
import { requireManifest } from './loading.js';

const LISTS = {
  bins: `
    SELECT b.id, b.packet, b.orchard, b.grade, b.count, b.grams, b.defects,
           b.remaining_count, b.remaining_grams,
           g.id AS merge_id, g.status AS merge_status, g.basket_tag AS merge_tag,
           g.remaining_count AS merge_remaining_count, g.remaining_grams AS merge_remaining_grams
    FROM bins b
    LEFT JOIN (
      SELECT m.shipment, m.bin, m.merge
      FROM basket_merge_members m
      JOIN basket_merges gm ON gm.shipment = m.shipment AND gm.id = m.merge
      WHERE gm.status <> 'canceled'
    ) m ON m.shipment = b.shipment AND m.bin = b.id
    LEFT JOIN basket_merges g ON g.shipment = m.shipment AND g.id = m.merge
    WHERE b.shipment = ? AND b.id > ? ORDER BY b.id LIMIT ?
  `,
  cartons: `
    SELECT c.id, c.packet, c.grade, c.grams, a.load AS active_load
    FROM cartons c LEFT JOIN carton_claims a ON a.shipment = c.shipment AND a.carton = c.id
    WHERE c.shipment = ? AND c.id > ? ORDER BY c.id LIMIT ?
  `,
  packets: `
    SELECT id, device, kind, digest, issued_at, rows
    FROM packets WHERE shipment = ? AND id > ? ORDER BY id LIMIT ?
  `,
  loads: `
    SELECT l.packet AS id, l.container, l.seal, l.grams, l.canceled_at,
           r.confirmed_at AS released_at, p.digest
    FROM loads l JOIN packets p ON p.shipment = l.shipment AND p.id = l.packet
    LEFT JOIN releases r ON r.shipment = l.shipment AND r.load = l.packet
    WHERE l.shipment = ? AND l.packet > ? ORDER BY l.packet LIMIT ?
  `,
};

export type Collection = keyof typeof LISTS;

export function shipmentSummary(db: WarehouseDatabase, id: string) {
  return db.transaction(() => ({
    shipment: requireShipment(db, id),
    devices: db.all('SELECT id, role FROM devices WHERE shipment = ? ORDER BY id', id),
    bins: db.one<{ recorded: number; available_fruit: number; available_grams: number }>(`
      SELECT count(*) AS recorded, coalesce(sum(remaining_count), 0) AS available_fruit,
             coalesce(sum(remaining_grams), 0) AS available_grams
      FROM bins WHERE shipment = ?
    `, id),
    cartons: db.one<{ packed: number; claimed: number }>(`
      SELECT (SELECT count(*) FROM cartons WHERE shipment = ?) AS packed,
             (SELECT count(*) FROM carton_claims WHERE shipment = ?) AS claimed
    `, id, id),
    loads: db.one<{ active: number; released: number }>(`
      SELECT (SELECT count(*) FROM loads WHERE shipment = ? AND canceled_at IS NULL) AS active,
             (SELECT count(*) FROM releases WHERE shipment = ?) AS released
    `, id, id),
    merges: db.one<{
      total: number; confirmed: number; pending: number; canceled: number;
      quota_fruit: number; quota_grams: number;
      available_fruit: number; available_grams: number;
    }>(`
      SELECT count(*) AS total,
             coalesce(sum(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END), 0) AS confirmed,
             coalesce(sum(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
             coalesce(sum(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END), 0) AS canceled,
             coalesce(sum(CASE WHEN status = 'confirmed' THEN quota_count ELSE 0 END), 0) AS quota_fruit,
             coalesce(sum(CASE WHEN status = 'confirmed' THEN quota_grams ELSE 0 END), 0) AS quota_grams,
             coalesce(sum(CASE WHEN status = 'confirmed' THEN remaining_count ELSE 0 END), 0) AS available_fruit,
             coalesce(sum(CASE WHEN status = 'confirmed' THEN remaining_grams ELSE 0 END), 0) AS available_grams
      FROM basket_merges WHERE shipment = ?
    `, id),
  }), true);
}

export function listShipment(db: WarehouseDatabase, shipment: string, collection: Collection, query: URLSearchParams) {
  const after = query.has('after') ? identifier(query.get('after'), 'after') : '';
  const limit = query.get('limit');
  if (limit !== null && !/^[1-9][0-9]{0,2}$/.test(limit)) {
    throw new WarehouseError('PAGE_LIMIT', '每页条数须使用 1 至 100 的十进制整数', {}, 422);
  }
  const pageSize = limit === null ? 25 : quantity(Number(limit), 'limit', 1, 100);
  return db.transaction(() => {
    requireShipment(db, shipment);
    const entries = db.all<{ id: string }>(LISTS[collection], shipment, after, pageSize + 1);
    const more = entries.length > pageSize;
    const items = entries.slice(0, pageSize);
    return { items, next: more ? items[items.length - 1].id : null };
  }, true);
}

export function cartonDetail(db: WarehouseDatabase, shipmentId: string, cartonId: string) {
  return db.transaction(() => {
    const carton = db.one(`
      SELECT c.id, c.grade, c.grams, c.packet, p.digest, a.load AS active_load
      FROM cartons c JOIN packets p ON p.shipment = c.shipment AND p.id = c.packet
      LEFT JOIN carton_claims a ON a.shipment = c.shipment AND a.carton = c.id
      WHERE c.shipment = ? AND c.id = ?
    `, shipmentId, cartonId);
    if (!carton) {
      throw new WarehouseError('CARTON_UNKNOWN', '箱号尚未入账', { shipmentId, cartonId }, 404);
    }
    const portions = db.all<{
      bin: string; count: number; grams: number; orchard: string; packet: string; digest: string;
      merge_id: string | null; merge_status: string | null;
    }>(`
      SELECT s.bin, s.count, s.grams, b.orchard, b.packet, p.digest,
             g.id AS merge_id, g.status AS merge_status
      FROM portions s
      JOIN bins b ON b.shipment = s.shipment AND b.id = s.bin
      JOIN packets p ON p.shipment = b.shipment AND p.id = b.packet
      LEFT JOIN (
        SELECT m.shipment, m.bin, m.merge
        FROM basket_merge_members m
        JOIN basket_merges gm ON gm.shipment = m.shipment AND gm.id = m.merge
        WHERE gm.status <> 'canceled'
      ) m ON m.shipment = s.shipment AND m.bin = s.bin
      LEFT JOIN basket_merges g ON g.shipment = m.shipment AND g.id = m.merge
      WHERE s.shipment = ? AND s.carton = ? ORDER BY s.bin
    `, shipmentId, cartonId);
    return { carton, portions };
  }, true);
}

export type BinTraceRow = {
  id: string; packet: string; orchard: string; grade: 'A' | 'B' | 'C';
  count: number; grams: number; defects: number;
  remaining_count: number; remaining_grams: number;
  device: string; packet_digest: string; packet_issued_at: number;
  merge_id: string | null; merge_status: string | null; merge_tag: string | null;
  merge_quota_count: number | null; merge_quota_grams: number | null;
  merge_remaining_count: number | null; merge_remaining_grams: number | null;
};

export type BinPortionRow = {
  carton: string; count: number; grams: number;
  carton_grade: 'A' | 'B' | 'C'; carton_grams: number;
  packing_packet: string; packing_digest: string;
};

export function binDetail(db: WarehouseDatabase, shipmentId: string, binId: string) {
  return db.transaction(() => {
    const bin = db.one<BinTraceRow>(`
      SELECT b.id, b.packet, b.orchard, b.grade, b.count, b.grams, b.defects,
             b.remaining_count, b.remaining_grams,
             p.device, p.digest AS packet_digest, p.issued_at,
             g.id AS merge_id, g.status AS merge_status, g.basket_tag AS merge_tag,
             g.quota_count AS merge_quota_count, g.quota_grams AS merge_quota_grams,
             g.remaining_count AS merge_remaining_count,
             g.remaining_grams AS merge_remaining_grams
      FROM bins b
      JOIN packets p ON p.shipment = b.shipment AND p.id = b.packet
      LEFT JOIN (
        SELECT m.shipment, m.bin, m.merge
        FROM basket_merge_members m
        JOIN basket_merges gm ON gm.shipment = m.shipment AND gm.id = m.merge
        WHERE gm.status <> 'canceled'
      ) m ON m.shipment = b.shipment AND m.bin = b.id
      LEFT JOIN basket_merges g ON g.shipment = m.shipment AND g.id = m.merge
      WHERE b.shipment = ? AND b.id = ?
    `, shipmentId, binId);
    if (!bin) {
      throw new WarehouseError('BIN_UNKNOWN', '原标签筐号尚未入账', { shipmentId, binId }, 404);
    }
    const portions = db.all<BinPortionRow>(`
      SELECT s.carton, s.count, s.grams,
             c.grade AS carton_grade, c.grams AS carton_grams,
             c.packet AS packing_packet, pp.digest AS packing_digest
      FROM portions s
      JOIN cartons c ON c.shipment = s.shipment AND c.id = s.carton
      JOIN packets pp ON pp.shipment = c.shipment AND pp.id = c.packet
      WHERE s.shipment = ? AND s.bin = ? ORDER BY s.carton
    `, shipmentId, binId);
    return { bin, portions };
  }, true);
}

export function loadDetail(db: WarehouseDatabase, shipmentId: string, loadId: string) {
  return db.transaction(() => {
    const load = requireManifest(db, shipmentId, loadId);
    const slots = db.all(`
      SELECT s.position, s.carton, s.grams, c.grade, c.packet AS packing_packet
      FROM slots s JOIN cartons c ON c.shipment = s.shipment AND c.id = s.carton
      WHERE s.shipment = ? AND s.load = ? ORDER BY s.position
    `, shipmentId, loadId);
    const status = load.released_at !== null ? 'released' : load.canceled_at !== null ? 'canceled' : 'staged';
    return { load, status, slots };
  }, true);
}
