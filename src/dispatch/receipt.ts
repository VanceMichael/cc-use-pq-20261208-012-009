import { MAX_FRAMES, unwrap, wrap, type Frame } from '../wire/envelope.js';
import { Reader, WireError, Writer } from '../wire/fields.js';
import { GRADES, MAX_CARTON_GRAMS, MAX_LOAD_GRAMS, type Grade } from '../wire/packets.js';

const MAGIC = 'CQR1';
const KINDS = new Set([1]);
const SUMMARY = 32;
const CARTON_EVIDENCE = 33;

export type CartonEvidence = {
  position: number;
  cartonId: string;
  grams: number;
  grade: Grade;
  packingDigest: string;
};

export type Receipt = {
  shipmentId: string;
  loadId: string;
  destination: string;
  containerId: string;
  seal: string;
  loadDigest: string;
  operator: string;
  confirmedAt: number;
  grams: number;
  cartons: CartonEvidence[];
};

function verifyTotal(receipt: Receipt): void {
  let total = 0;
  const identifiers = new Set<string>();
  for (const [index, carton] of receipt.cartons.entries()) {
    if (carton.position !== index + 1 || identifiers.has(carton.cartonId)) {
      throw new WireError('RECEIPT_ORDER', '回执的货位须连续且箱号须唯一', { frame: index + 1 });
    }
    total += carton.grams;
    identifiers.add(carton.cartonId);
  }
  if (total !== receipt.grams) {
    throw new WireError('RECEIPT_TOTAL', '回执箱重之和与总重不符');
  }
}

export function encodeReceipt(receipt: Receipt): Buffer {
  verifyTotal(receipt);
  const header = new Writer().u8(SUMMARY)
    .id(receipt.shipmentId, 'shipmentId').id(receipt.loadId, 'loadId')
    .id(receipt.destination, 'destination').id(receipt.containerId, 'containerId')
    .id(receipt.seal, 'seal').hash(receipt.loadDigest, 'loadDigest')
    .id(receipt.operator, 'operator').epoch(receipt.confirmedAt, 'confirmedAt')
    .number(receipt.grams, 'loadGrams', 4, 1, MAX_LOAD_GRAMS);
  const cartons = receipt.cartons.map((carton) => new Writer().u8(CARTON_EVIDENCE)
    .number(carton.position, 'position', 2, 1, MAX_FRAMES - 1)
    .id(carton.cartonId, 'cartonId')
    .number(carton.grams, 'grams', 4, 1, MAX_CARTON_GRAMS)
    .number(GRADES.indexOf(carton.grade), 'grade', 1, 0, 1)
    .hash(carton.packingDigest, 'packingDigest').finish());
  return wrap(MAGIC, 1, [header.finish(), ...cartons]);
}

function taggedReader(frame: Frame, tag: number): Reader {
  const row = new Reader(frame.bytes, frame.offset, frame.index);
  if (row.u8('tag') !== tag) {
    throw new WireError('RECORD_TYPE', '回执记录类型错误', row.detail('tag', 0));
  }
  return row;
}

function readCarton(frame: Frame): CartonEvidence {
  const row = taggedReader(frame, CARTON_EVIDENCE);
  const carton = {
    position: row.number('position', 2, 1, MAX_FRAMES - 1),
    cartonId: row.id('cartonId'),
    grams: row.number('grams', 4, 1, MAX_CARTON_GRAMS),
    grade: GRADES[row.number('grade', 1, 0, 1)],
    packingDigest: row.hash('packingDigest'),
  };
  row.end();
  return carton;
}

export function decodeReceipt(bytes: Buffer): { receipt: Receipt; digest: string } {
  const { frames, digest } = unwrap(bytes, MAGIC, KINDS);
  if (frames.length < 2) {
    throw new WireError('EMPTY_RECEIPT', '回执缺少装柜箱明细');
  }
  const [summary, ...cartons] = frames;
  const row = taggedReader(summary, SUMMARY);
  const receipt = {
    shipmentId: row.id('shipmentId'),
    loadId: row.id('loadId'),
    destination: row.id('destination'),
    containerId: row.id('containerId'),
    seal: row.id('seal'),
    loadDigest: row.hash('loadDigest'),
    operator: row.id('operator'),
    confirmedAt: row.epoch('confirmedAt'),
    grams: row.number('loadGrams', 4, 1, MAX_LOAD_GRAMS),
    cartons: cartons.map(readCarton),
  };
  row.end('summary');
  verifyTotal(receipt);
  return { receipt, digest };
}
