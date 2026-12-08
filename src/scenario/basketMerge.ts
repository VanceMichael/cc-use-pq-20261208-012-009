import type { PackPacket, SortPacket, LoadPacket } from '../wire/packets.js';
import { WINDOW_START } from './orchard.js';

// 两条分选线短暂共用同一个转运筐 TB-07：
// SORT-L1 先入账原标签 L1-TB07；SORT-L2 离线补传旧记录，原标签为 L2-TB07。
// 两个标签记录的是同一批 120 果 / 21600 克实物。
export const MERGE_SHIPMENT = 'YD-SHARED-09';
export const SHARED_BASKET_TAG = 'TB-07';
export const SHARED_COUNT = 120;
export const SHARED_GRAMS = 21600;

export function sharedRegistration() {
  return {
    id: MERGE_SHIPMENT,
    destination: 'MANILA',
    allowedGrades: ['A', 'B'] as string[],
    minCartons: 2,
    maxGrams: 50000,
    opensAt: WINDOW_START,
    closesAt: WINDOW_START + 20000,
    devices: [
      { id: 'SORT-L1', role: 'sort' as const },
      { id: 'SORT-L2', role: 'sort' as const },
      { id: 'PACK-1', role: 'pack' as const },
      { id: 'LOAD-1', role: 'load' as const },
    ],
  };
}

export function lineOneSort(): SortPacket {
  return {
    kind: 'sort', shipmentId: MERGE_SHIPMENT, packetId: 'SP-L1-07',
    deviceId: 'SORT-L1', issuedAt: WINDOW_START + 100,
    bins: [
      { id: 'L1-TB07', orchard: 'ORCHARD-1', grade: 'A', count: SHARED_COUNT, grams: SHARED_GRAMS, defects: 1 },
    ],
  };
}

// 另一台分选设备离线补传的旧记录：标签编号不同，实物与额度相同。
export function lineTwoSort(): SortPacket {
  return {
    kind: 'sort', shipmentId: MERGE_SHIPMENT, packetId: 'SP-L2-07',
    deviceId: 'SORT-L2', issuedAt: WINDOW_START + 120,
    bins: [
      { id: 'L2-TB07', orchard: 'ORCHARD-1', grade: 'A', count: SHARED_COUNT, grams: SHARED_GRAMS, defects: 1 },
    ],
  };
}

// 归并确认之前，按 L1 原标签已经确认的两箱来源。
export function preMergePack(): PackPacket {
  return {
    kind: 'pack', shipmentId: MERGE_SHIPMENT, packetId: 'PP-PRE',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 200,
    cartons: [
      { id: 'BOX-PRE-1', grade: 'A', grams: 3600, portions: [
        { binId: 'L1-TB07', count: 20, grams: 3600 },
      ] },
    ],
  };
}

export function midMergePack(): PackPacket {
  return {
    kind: 'pack', shipmentId: MERGE_SHIPMENT, packetId: 'PP-MID',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 250,
    cartons: [
      { id: 'BOX-MID', grade: 'A', grams: 1800, portions: [
        { binId: 'L1-TB07', count: 10, grams: 1800 },
      ] },
    ],
  };
}

// 归并生效后，分别用两个原标签装箱，但都占用同一份归并额度。
export function postMergePackA(): PackPacket {
  return {
    kind: 'pack', shipmentId: MERGE_SHIPMENT, packetId: 'PP-POST-A',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 400,
    cartons: [
      { id: 'BOX-POST-A', grade: 'A', grams: 5400, portions: [
        { binId: 'L2-TB07', count: 30, grams: 5400 },
      ] },
    ],
  };
}

export function postMergePackB(): PackPacket {
  return {
    kind: 'pack', shipmentId: MERGE_SHIPMENT, packetId: 'PP-POST-B',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 450,
    cartons: [
      { id: 'BOX-POST-B', grade: 'A', grams: 10800, portions: [
        { binId: 'L1-TB07', count: 60, grams: 10800 },
      ] },
    ],
  };
}

// 超出归并剩余额度的装箱：L1 标签自身余额尚够，但共享额度只剩 60 果 / 10800 克。
export function overCapPack(): PackPacket {
  return {
    kind: 'pack', shipmentId: MERGE_SHIPMENT, packetId: 'PP-OVER',
    deviceId: 'PACK-1', issuedAt: WINDOW_START + 460,
    cartons: [
      { id: 'BOX-OVER', grade: 'A', grams: 12600, portions: [
        { binId: 'L1-TB07', count: 70, grams: 12600 },
      ] },
    ],
  };
}

export function mergeConfirmation() {
  return {
    mergeId: 'MG-TB07',
    basketTag: SHARED_BASKET_TAG,
    operator: 'DESK-1',
    at: WINDOW_START + 300,
    quotaCount: SHARED_COUNT,
    quotaGrams: SHARED_GRAMS,
    members: [
      { deviceId: 'SORT-L1', binId: 'L1-TB07' },
      { deviceId: 'SORT-L2', binId: 'L2-TB07' },
    ],
  };
}

// 同号但实际不同的两只筐：编号都带 K-07，果数/等级/重量完全不同。
export function sameNumberLineOne(): SortPacket {
  return {
    kind: 'sort', shipmentId: MERGE_SHIPMENT, packetId: 'SP-K07-A',
    deviceId: 'SORT-L1', issuedAt: WINDOW_START + 100,
    bins: [
      { id: 'K07-A', orchard: 'ORCHARD-1', grade: 'A', count: 100, grams: 18000, defects: 1 },
    ],
  };
}

export function sameNumberLineTwo(): SortPacket {
  return {
    kind: 'sort', shipmentId: MERGE_SHIPMENT, packetId: 'SP-K07-B',
    deviceId: 'SORT-L2', issuedAt: WINDOW_START + 110,
    bins: [
      { id: 'K07-B', orchard: 'ORCHARD-2', grade: 'B', count: 60, grams: 10800, defects: 2 },
    ],
  };
}

export function trapMergeConfirmation() {
  return {
    mergeId: 'MG-K07-TRAP',
    basketTag: 'K-07',
    operator: 'DESK-1',
    at: WINDOW_START + 300,
    quotaCount: 100,
    quotaGrams: 18000,
    members: [
      { deviceId: 'SORT-L1', binId: 'K07-A' },
      { deviceId: 'SORT-L2', binId: 'K07-B' },
    ],
  };
}

export function sharedLoad(): LoadPacket {
  return {
    kind: 'load', shipmentId: MERGE_SHIPMENT, packetId: 'LP-MERGE',
    deviceId: 'LOAD-1', issuedAt: WINDOW_START + 500,
    containerId: 'CONT-MERGE', seal: 'SEAL-MERGE', grams: 19800,
    slots: [
      { cartonId: 'BOX-PRE-1', position: 1, grams: 3600 },
      { cartonId: 'BOX-POST-A', position: 2, grams: 5400 },
      { cartonId: 'BOX-POST-B', position: 3, grams: 10800 },
    ],
  };
}
