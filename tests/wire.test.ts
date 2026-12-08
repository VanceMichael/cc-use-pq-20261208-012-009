import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { MAX_FRAME_BYTES, MAX_FRAMES, MAX_PACKET_BYTES, sha256, unwrap, wrap } from '../src/wire/envelope.js';
import { Reader, Writer, WireError } from '../src/wire/fields.js';
import { decodePacket, encodePacket } from '../src/wire/packets.js';
import { decodeReceipt, encodeReceipt, type Receipt } from '../src/dispatch/receipt.js';
import { loading, packing, sorting, WINDOW_START } from '../src/scenario/orchard.js';

function isCode(code: string) {
  return (error: unknown) => error instanceof WireError && error.code === code;
}

function changeHeader(bytes: Buffer, edit: (copy: Buffer) => void): Buffer {
  const copy = Buffer.from(bytes);
  edit(copy);
  copy.writeUInt32LE(crc32(copy.subarray(0, 16)), 16);
  sha256(copy.subarray(0, -32)).copy(copy, copy.length - 32);
  return copy;
}

function exampleReceipt(): Receipt {
  return {
    shipmentId: 'SHIP-1',
    loadId: 'LOAD-1',
    destination: 'MANILA',
    containerId: 'CONT-1',
    seal: 'SEAL-1',
    operator: 'GUARD-1',
    confirmedAt: WINDOW_START,
    grams: 4200,
    loadDigest: 'a'.repeat(64),
    cartons: [
      { position: 1, cartonId: 'BOX-1', grams: 2000, grade: 'A', packingDigest: 'b'.repeat(64) },
      { position: 2, cartonId: 'BOX-2', grams: 2200, grade: 'B', packingDigest: 'c'.repeat(64) },
    ],
  };
}

test('三类设备包独立往返，保留来源、时点、重量和行位置', () => {
  for (const packet of [sorting(), packing(), loading()]) {
    const bytes = encodePacket(packet);
    const decoded = decodePacket(bytes);
    assert.deepEqual(decoded.packet, packet);
    assert.equal(decoded.digest, bytes.subarray(-32).toString('hex'));
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQP1');
    assert.equal(bytes[4], 1);
    assert.equal(bytes.readUInt16LE(6), 0);
    assert.equal(bytes.readUInt32LE(12), bytes.length - 52);
    assert.equal(bytes.readUInt32LE(16), crc32(bytes.subarray(0, 16)));
  }
});

test('包头和尾部的失败可按固定业务错误区分', () => {
  const original = encodePacket(sorting());
  const wrongMagic = Buffer.from(original);
  wrongMagic[0] = 0;
  const wrongHeader = Buffer.from(original);
  wrongHeader[7] = 1;
  const wrongVersion = changeHeader(original, copy => copy.writeUInt8(2, 4));
  const wrongKind = changeHeader(original, copy => copy.writeUInt8(99, 5));
  const wrongReserved = changeHeader(original, copy => copy.writeUInt16LE(1, 6));
  const count = changeHeader(original, copy => copy.writeUInt32LE(0, 8));
  assert.throws(() => decodePacket(wrongMagic), isCode('MAGIC'));
  assert.throws(() => decodePacket(wrongHeader), isCode('HEADER_CRC'));
  assert.throws(() => decodePacket(wrongVersion), isCode('VERSION'));
  assert.throws(() => decodePacket(wrongKind), isCode('HEADER_FIELDS'));
  assert.throws(() => decodePacket(wrongReserved), isCode('HEADER_FIELDS'));
  assert.throws(() => decodePacket(count), isCode('COUNT'));
  assert.throws(() => decodePacket(Buffer.concat([original, Buffer.from([1])])), isCode('TRAILING_BYTES'));
  assert.throws(() => decodePacket(original.subarray(0, -1)), isCode('TRUNCATED_PACKET'));
  assert.deepEqual(decodePacket(original).packet, sorting());
});

test('内层帧边界、帧校验与整包摘要分别校验', () => {
  const original = encodePacket(packing());
  const oversized = Buffer.from(original);
  oversized.writeUInt32LE(MAX_FRAME_BYTES + 1, 20);
  const truncatedFrame = Buffer.from(original);
  truncatedFrame.writeUInt32LE(original.length, 20);
  const badFrame = Buffer.from(original);
  badFrame[28] ^= 1;
  const wrongCount = changeHeader(original, copy => copy.writeUInt32LE(1, 8));
  const unavailable = changeHeader(original, copy => copy.writeUInt32LE(MAX_FRAMES, 8));
  const badDigest = Buffer.from(original);
  badDigest[badDigest.length - 1] ^= 1;
  assert.throws(() => decodePacket(oversized), isCode('FRAME_LIMIT'));
  assert.throws(() => decodePacket(truncatedFrame), isCode('FRAME_LENGTH_MISMATCH'));
  assert.throws(() => decodePacket(badFrame), (error: unknown) => error instanceof WireError
    && error.code === 'FRAME_CRC' && error.detail.frame === 0 && error.detail.offset === 24);
  assert.throws(() => decodePacket(wrongCount), isCode('BODY_LENGTH_MISMATCH'));
  assert.throws(() => decodePacket(unavailable), isCode('FRAME_COUNT_MISMATCH'));
  assert.throws(() => decodePacket(badDigest), isCode('PACKET_DIGEST'));
  assert.deepEqual(decodePacket(original).packet, packing());
});

test('即使运输校验正确，包内不可识别的标签和尾字段也会报错', () => {
  const original = encodePacket(loading());
  const { frames } = unwrap(original, 'CQP1', new Set([3]));
  const unsupported = Buffer.from(frames[1].bytes);
  unsupported[0] = 16;
  const badTag = wrap('CQP1', 3, [frames[0].bytes, unsupported, frames[2].bytes]);
  const extra = Buffer.concat([frames[1].bytes, Buffer.from([7])]);
  const badEnd = wrap('CQP1', 3, [frames[0].bytes, extra, frames[2].bytes]);
  assert.throws(() => decodePacket(badTag), isCode('RECORD_TYPE'));
  assert.throws(() => decodePacket(badEnd), (error: unknown) => error instanceof WireError && error.detail.frame === 1);
  assert.equal(decodePacket(original).packet.kind, 'load');
});

test('固定种子离线健壮性回归覆盖长度与内容断点', () => {
  const fixtures = [sorting(), packing(), loading()].map(encodePacket);
  let state = 4321;
  function sample(limit: number): number {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % limit;
  }
  for (const data of fixtures) {
    for (let trial = 0; trial < 96; trial += 1) {
      const cut = sample(data.length);
      assert.throws(() => decodePacket(data.subarray(0, cut)), WireError);
      const damaged = Buffer.from(data);
      damaged[sample(data.length)] ^= 1 << sample(8);
      assert.throws(() => decodePacket(damaged), WireError);
    }
  }
  assert.deepEqual(fixtures.map(a => decodePacket(a).packet.kind), ['sort', 'pack', 'load']);
});

test('空记录、单帧和整包预算具有独立边界', () => {
  assert.throws(() => wrap('CQP1', 1, []), isCode('COUNT'));
  assert.throws(() => wrap('CQP1', 1, [Buffer.alloc(0)]), isCode('FRAME_LIMIT'));
  assert.throws(() => wrap('CQP1', 1, [Buffer.alloc(MAX_FRAME_BYTES + 1)]), isCode('FRAME_LIMIT'));
  const large = Buffer.alloc(MAX_FRAME_BYTES);
  const frames = Array.from({ length: 135 }, () => large);
  assert.throws(() => wrap('CQP1', 1, frames), isCode('PACKET_LIMIT'));
  assert.throws(() => decodePacket(Buffer.alloc(MAX_PACKET_BYTES + 1)), isCode('PACKET_LIMIT'));
  assert.equal(unwrap(wrap('CQP1', 1, [large]), 'CQP1', new Set([1])).frames[0].bytes.length, MAX_FRAME_BYTES);
});

test('字段游标使用绝对帧位置并拒收越过剩余字节的字段', () => {
  const buffer = new Writer().u8(7).id('BIN-A', 'bin').epoch(WINDOW_START, 'time')
    .number(7200, 'grams', 4, 1, 50000).finish();
  const reader = new Reader(buffer, 40, 7);
  assert.equal(reader.u8('tag'), 7);
  assert.equal(reader.id('bin'), 'BIN-A');
  assert.equal(reader.epoch('time'), WINDOW_START);
  assert.equal(reader.number('grams', 4, 1, 50000), 7200);
  reader.end();
  assert.throws(() => reader.u8('extra'), (error: unknown) => error instanceof WireError
    && error.detail.frame === 7 && error.detail.field === 'extra' && error.detail.offset === 40 + buffer.length);
});

test('回执保留各货位来源摘要，验签前核对箱重及顺序', () => {
  const receipt = exampleReceipt();
  const bytes = encodeReceipt(receipt);
  assert.equal(bytes.subarray(0, 4).toString('ascii'), 'CQR1');
  assert.deepEqual(decodeReceipt(bytes).receipt, receipt);
  assert.equal(decodeReceipt(bytes).digest, bytes.subarray(-32).toString('hex'));
  assert.throws(() => decodePacket(bytes), isCode('MAGIC'));
  assert.throws(() => decodeReceipt(encodePacket(loading())), isCode('MAGIC'));
  assert.throws(() => encodeReceipt({ ...receipt, grams: 4000 }), isCode('RECEIPT_TOTAL'));
  assert.throws(() => encodeReceipt({ ...receipt, cartons: [...receipt.cartons].reverse() }), isCode('RECEIPT_ORDER'));
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 5] ^= 1;
  assert.throws(() => decodeReceipt(corrupt), isCode('PACKET_DIGEST'));
});

