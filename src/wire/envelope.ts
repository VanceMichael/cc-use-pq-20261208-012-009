import { createHash, timingSafeEqual } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { WireError } from './fields.js';

export const MAX_PACKET_BYTES = 512 * 1024;
export const MAX_FRAMES = 2048;
export const MAX_FRAME_BYTES = 4096;

const HEADER_BYTES = 20;
const FRAME_HEADER_BYTES = 8;
const HASH_BYTES = 32;

export type Frame = {
  bytes: Buffer;
  offset: number;
  index: number;
};

export function sha256(bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest();
}

export function wrap(magic: string, kind: number, frames: Buffer[]): Buffer {
  if (frames.length < 1 || frames.length > MAX_FRAMES) {
    throw new WireError('COUNT', '记录数超出允许范围');
  }
  const lengths = frames.map((frame) => {
    if (frame.length < 1 || frame.length > MAX_FRAME_BYTES) {
      throw new WireError('FRAME_LIMIT', '记录大小超出允许范围');
    }
    return FRAME_HEADER_BYTES + frame.length;
  });
  const bodyLength = lengths.reduce((a, b) => a + b, 0);
  if (bodyLength + HEADER_BYTES + HASH_BYTES > MAX_PACKET_BYTES) {
    throw new WireError('PACKET_LIMIT', '交接包超出大小上限');
  }
  const content = Buffer.alloc(HEADER_BYTES + bodyLength);
  content.write(magic, 0, 4, 'ascii');
  content.writeUInt8(1, 4);
  content.writeUInt8(kind, 5);
  content.writeUInt32LE(frames.length, 8);
  content.writeUInt32LE(bodyLength, 12);
  content.writeUInt32LE(crc32(content.subarray(0, 16)), 16);
  let cursor = HEADER_BYTES;
  for (const frame of frames) {
    content.writeUInt32LE(frame.length, cursor);
    content.writeUInt32LE(crc32(frame), cursor + 4);
    frame.copy(content, cursor + FRAME_HEADER_BYTES);
    cursor += FRAME_HEADER_BYTES + frame.length;
  }
  return Buffer.concat([content, sha256(content)]);
}

export function unwrap(bytes: Buffer, magic: string, kinds: ReadonlySet<number>): {
  kind: number;
  frames: Frame[];
  digest: string;
} {
  if (bytes.length > MAX_PACKET_BYTES) {
    throw new WireError('PACKET_LIMIT', '交接包超出大小上限', { offset: MAX_PACKET_BYTES });
  }
  if (bytes.length < HEADER_BYTES) {
    throw new WireError('TRUNCATED_HEADER', '交接包头截断', { offset: bytes.length });
  }
  if (!bytes.subarray(0, 4).equals(Buffer.from(magic, 'ascii'))) {
    throw new WireError('MAGIC', '交接包标记不匹配', { offset: 0 });
  }
  if (crc32(bytes.subarray(0, 16)) !== bytes.readUInt32LE(16)) {
    throw new WireError('HEADER_CRC', '交接包头校验失败', { offset: 16 });
  }
  if (bytes[4] !== 1) {
    throw new WireError('VERSION', '交接包版本不受支持', { offset: 4 });
  }
  const kind = bytes[5];
  if (!kinds.has(kind) || bytes.readUInt16LE(6) !== 0) {
    throw new WireError('HEADER_FIELDS', '包类型或保留位不受支持', { offset: 5 });
  }
  const count = bytes.readUInt32LE(8);
  if (count < 1 || count > MAX_FRAMES) {
    throw new WireError('COUNT', '记录数超出允许范围', { offset: 8 });
  }
  const end = HEADER_BYTES + bytes.readUInt32LE(12);
  const total = end + HASH_BYTES;
  if (total > MAX_PACKET_BYTES) {
    throw new WireError('PACKET_LIMIT', '包头声明的大小超出上限', { offset: 12 });
  }
  if (total !== bytes.length) {
    throw new WireError(total > bytes.length ? 'TRUNCATED_PACKET' : 'TRAILING_BYTES',
      total > bytes.length ? '实际字节不足以容纳声明的包和尾部摘要' : '交接包后有多余字节',
      { offset: Math.min(total, bytes.length) });
  }
  const frames: Frame[] = [];
  let cursor = HEADER_BYTES;
  for (let index = 0; index < count; index++) {
    const detail = { offset: cursor, frame: index };
    if (end - cursor < FRAME_HEADER_BYTES) {
      throw new WireError('FRAME_COUNT_MISMATCH', '记录头数量与包头声明不符', detail);
    }
    const length = bytes.readUInt32LE(cursor);
    const start = cursor + FRAME_HEADER_BYTES;
    if (length < 1 || length > MAX_FRAME_BYTES) {
      throw new WireError('FRAME_LIMIT', '记录声明大小超出允许范围', detail);
    }
    if (length > end - start) {
      throw new WireError('FRAME_LENGTH_MISMATCH', '记录跨过包体边界', detail);
    }
    const frame = bytes.subarray(start, start + length);
    if (crc32(frame) !== bytes.readUInt32LE(cursor + 4)) {
      throw new WireError('FRAME_CRC', '记录校验失败', { offset: cursor + 4, frame: index });
    }
    frames.push({ bytes: frame, offset: start, index });
    cursor = start + length;
  }
  if (cursor !== end) {
    throw new WireError('BODY_LENGTH_MISMATCH', '记录扫描结束后包体仍有剩余字节', { offset: cursor });
  }
  const digest = bytes.subarray(end);
  if (!timingSafeEqual(sha256(bytes.subarray(0, end)), digest)) {
    throw new WireError('PACKET_DIGEST', '整包摘要校验失败', { offset: end });
  }
  return { kind, frames, digest: digest.toString('hex') };
}
