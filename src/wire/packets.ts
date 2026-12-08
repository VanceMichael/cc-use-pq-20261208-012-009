import { MAX_FRAMES, unwrap, wrap, type Frame } from './envelope.js';
import { array, object, Reader, WireError, Writer } from './fields.js';

export const GRADES = ['A', 'B', 'C'] as const;
export type Grade = typeof GRADES[number];
export const MAX_BIN_ITEMS = 2000;
export const MAX_BIN_GRAMS = 800_000;
export const MAX_CARTON_GRAMS = 40_000;
export const MAX_PORTIONS = 12;
export const MAX_LOAD_GRAMS = 32_000_000;

export type Header = {
  shipmentId: string;
  packetId: string;
  deviceId: string;
  issuedAt: number;
};

export type Bin = {
  id: string;
  orchard: string;
  grade: Grade;
  count: number;
  grams: number;
  defects: number;
};

export type Portion = { binId: string; count: number; grams: number };
export type Carton = { id: string; grade: Grade; grams: number; portions: Portion[] };
export type Slot = { position: number; cartonId: string; grams: number };

export type SortPacket = Header & { kind: 'sort'; bins: Bin[] };
export type PackPacket = Header & { kind: 'pack'; cartons: Carton[] };
export type LoadPacket = Header & {
  kind: 'load';
  containerId: string;
  seal: string;
  grams: number;
  slots: Slot[];
};

export type Packet = SortPacket | PackPacket | LoadPacket;

const MAGIC = 'CQP1';
const KIND = { sort: 1, pack: 2, load: 3 } as const;
const KIND_CODES = new Set<number>(Object.values(KIND));
const MANIFEST = 1;
const BIN = 16;
const CARTON = 17;
const SLOT = 18;

function reader(frame: Frame, expected: number): Reader {
  const row = new Reader(frame.bytes, frame.offset, frame.index);
  if (row.u8('tag') !== expected) {
    throw new WireError('RECORD_TYPE', '记录类型与所在包或位置不匹配', row.detail('tag', 0));
  }
  return row;
}

export function grade(value: unknown): Grade {
  if (value === 'A' || value === 'B' || value === 'C') {
    return value;
  }
  throw new WireError('FIELD', '等级须为 A、B 或 C', { field: 'grade' });
}

function readGrade(row: Reader): Grade {
  return GRADES[row.number('grade', 1, 0, 2)];
}

function writeGrade(row: Writer, value: unknown): Writer {
  return row.u8(GRADES.indexOf(grade(value)));
}

function readHeader(row: Reader): Header {
  return {
    shipmentId: row.id('shipmentId'),
    packetId: row.id('packetId'),
    deviceId: row.id('deviceId'),
    issuedAt: row.epoch('issuedAt'),
  };
}

function writeHeader(row: Record<string, unknown>): Writer {
  return new Writer().u8(MANIFEST)
    .id(row.shipmentId, 'shipmentId')
    .id(row.packetId, 'packetId')
    .id(row.deviceId, 'deviceId')
    .epoch(row.issuedAt, 'issuedAt');
}

function decodeBin(frame: Frame): Bin {
  const row = reader(frame, BIN);
  const bin = {
    id: row.id('binId'),
    orchard: row.id('orchard'),
    grade: readGrade(row),
    count: row.number('count', 2, 1, MAX_BIN_ITEMS),
    grams: row.number('grams', 4, 1, MAX_BIN_GRAMS),
    defects: row.number('defects', 2, 0, MAX_BIN_ITEMS),
  };
  row.end();
  return bin;
}

function encodeBin(input: unknown): Buffer {
  const bin = object(input, 'bin');
  return writeGrade(new Writer().u8(BIN).id(bin.id, 'binId').id(bin.orchard, 'orchard'), bin.grade)
    .number(bin.count, 'count', 2, 1, MAX_BIN_ITEMS)
    .number(bin.grams, 'grams', 4, 1, MAX_BIN_GRAMS)
    .number(bin.defects, 'defects', 2, 0, MAX_BIN_ITEMS)
    .finish();
}

function decodeCarton(frame: Frame): Carton {
  const row = reader(frame, CARTON);
  const id = row.id('cartonId');
  const cartonGrade = readGrade(row);
  const grams = row.number('grams', 4, 1, MAX_CARTON_GRAMS);
  const portionCount = row.number('portionCount', 1, 1, MAX_PORTIONS);
  const portions: Portion[] = [];
  for (let i = 0; i < portionCount; i++) {
    portions.push({
      binId: row.id('binId'),
      count: row.number('count', 2, 1, MAX_BIN_ITEMS),
      grams: row.number('portionGrams', 4, 1, MAX_CARTON_GRAMS),
    });
  }
  row.end();
  return { id, grade: cartonGrade, grams, portions };
}

function encodeCarton(input: unknown): Buffer {
  const carton = object(input, 'carton');
  const portions = array(carton.portions, 'portions', 1, MAX_PORTIONS);
  const row = writeGrade(new Writer().u8(CARTON).id(carton.id, 'cartonId'), carton.grade)
    .number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .u8(portions.length);
  for (const item of portions) {
    const portion = object(item, 'portion');
    row.id(portion.binId, 'binId')
      .number(portion.count, 'count', 2, 1, MAX_BIN_ITEMS)
      .number(portion.grams, 'portionGrams', 4, 1, MAX_CARTON_GRAMS);
  }
  return row.finish();
}

function decodeSlot(frame: Frame): Slot {
  const row = reader(frame, SLOT);
  const slot = {
    position: row.number('position', 2, 1, MAX_FRAMES - 1),
    cartonId: row.id('cartonId'),
    grams: row.number('grams', 4, 1, MAX_CARTON_GRAMS),
  };
  row.end();
  return slot;
}

function encodeSlot(input: unknown): Buffer {
  const slot = object(input, 'slot');
  return new Writer().u8(SLOT)
    .number(slot.position, 'position', 2, 1, MAX_FRAMES - 1)
    .id(slot.cartonId, 'cartonId')
    .number(slot.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .finish();
}

export function decodePacket(bytes: Buffer): { packet: Packet; digest: string } {
  const { kind, frames, digest } = unwrap(bytes, MAGIC, KIND_CODES);
  if (frames.length < 2) {
    throw new WireError('EMPTY_PACKET', '交接包缺少业务记录');
  }
  const [manifest, ...rows] = frames;
  const row = reader(manifest, MANIFEST);
  const header = readHeader(row);
  let packet: Packet;
  switch (kind) {
    case KIND.sort:
      row.end('manifest');
      packet = { ...header, kind: 'sort', bins: rows.map(decodeBin) };
      break;
    case KIND.pack:
      row.end('manifest');
      packet = { ...header, kind: 'pack', cartons: rows.map(decodeCarton) };
      break;
    default: {
      const containerId = row.id('containerId');
      const seal = row.id('seal');
      const grams = row.number('loadGrams', 4, 1, MAX_LOAD_GRAMS);
      row.end('manifest');
      packet = { ...header, kind: 'load', containerId, seal, grams, slots: rows.map(decodeSlot) };
    }
  }
  return { packet, digest };
}

export function encodePacket(input: unknown): Buffer {
  const packet = object(input, 'packet');
  const header = writeHeader(packet);
  switch (packet.kind) {
    case 'sort':
      return wrap(MAGIC, KIND.sort, [header.finish(), ...array(packet.bins, 'bins', 1, MAX_FRAMES - 1).map(encodeBin)]);
    case 'pack':
      return wrap(MAGIC, KIND.pack, [header.finish(), ...array(packet.cartons, 'cartons', 1, MAX_FRAMES - 1).map(encodeCarton)]);
    case 'load':
      header.id(packet.containerId, 'containerId')
        .id(packet.seal, 'seal')
        .number(packet.grams, 'loadGrams', 4, 1, MAX_LOAD_GRAMS);
      return wrap(MAGIC, KIND.load, [header.finish(), ...array(packet.slots, 'slots', 1, MAX_FRAMES - 1).map(encodeSlot)]);
    default:
      throw new WireError('FIELD', '包类型须为 sort、pack 或 load', { field: 'kind' });
  }
}
