import { identifier, quantity } from '../wire/fields.js';
import { WarehouseDatabase, WarehouseError } from './database.js';
import { requireShipment } from './intake.js';
import { requireManifest } from './loading.js';

const LISTS = {
  bins: `
    SELECT id, packet, orchard, grade, count, grams, defects, remaining_count, remaining_grams
    FROM bins WHERE shipment = ? AND id > ? ORDER BY id LIMIT ?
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
    bins: db.one(`
      SELECT count(*) AS recorded, coalesce(sum(remaining_count), 0) AS available_fruit,
             coalesce(sum(remaining_grams), 0) AS available_grams
      FROM bins WHERE shipment = ?
    `, id),
    cartons: db.one(`
      SELECT (SELECT count(*) FROM cartons WHERE shipment = ?) AS packed,
             (SELECT count(*) FROM carton_claims WHERE shipment = ?) AS claimed
    `, id, id),
    loads: db.one(`
      SELECT (SELECT count(*) FROM loads WHERE shipment = ? AND canceled_at IS NULL) AS active,
             (SELECT count(*) FROM releases WHERE shipment = ?) AS released
    `, id, id),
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
    const portions = db.all(`
      SELECT s.bin, s.count, s.grams, b.orchard, b.packet, p.digest
      FROM portions s JOIN bins b ON b.shipment = s.shipment AND b.id = s.bin
      JOIN packets p ON p.shipment = b.shipment AND p.id = b.packet
      WHERE s.shipment = ? AND s.carton = ? ORDER BY s.bin
    `, shipmentId, cartonId);
    return { carton, portions };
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
