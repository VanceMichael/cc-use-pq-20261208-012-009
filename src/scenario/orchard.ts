import { type LoadPacket, type PackPacket, type SortPacket } from '../wire/packets.js';

export const WINDOW_START = 1796682000000;
export const SHIPMENT = 'YD-EXPORT-08';

export function registration() {
  return {
    id: SHIPMENT,
    destination: 'MANILA',
    allowedGrades: ['A', 'B'],
    minCartons: 2,
    maxGrams: 50000,
    opensAt: WINDOW_START,
    closesAt: WINDOW_START + 10000,
    devices: [
      { id: 'SORT-1', role: 'sort' },
      { id: 'PACK-1', role: 'pack' },
      { id: 'LOAD-1', role: 'load' },
    ],
  };
}

export function sorting(): SortPacket {
  return {
    kind: 'sort', shipmentId: SHIPMENT, packetId: 'SP-1',
    deviceId: 'SORT-1', issuedAt: WINDOW_START + 100,
    bins: [
      { id: 'BIN-A', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000, defects: 1 },
      { id: 'BIN-B', orchard: 'ORCHARD-2', grade: 'B', count: 100, grams: 18000, defects: 5 },
    ],
  };
}

export function packing(): PackPacket {
  return {
    kind: 'pack', shipmentId: SHIPMENT, packetId: 'PP-1',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 200,
    cartons: [
      { id: 'BOX-A', grade: 'A', grams: 3600, portions: [{ binId: 'BIN-A', count: 20, grams: 3600 }] },
      { id: 'BOX-B', grade: 'B', grams: 3600, portions: [{ binId: 'BIN-B', count: 20, grams: 3600 }] },
    ],
  };
}

export function loading(): LoadPacket {
  return {
    kind: 'load', shipmentId: SHIPMENT, packetId: 'LP-1',
    deviceId: 'LOAD-1', issuedAt: WINDOW_START + 300,
    containerId: 'CONT-1', seal: 'SEAL-1', grams: 7200,
    slots: [
      { cartonId: 'BOX-A', position: 1, grams: 3600 },
      { cartonId: 'BOX-B', position: 2, grams: 3600 },
    ],
  };
}

