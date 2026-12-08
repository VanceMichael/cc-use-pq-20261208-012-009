export type ErrorDetail = {
  offset?: number;
  frame?: number;
  field?: string;
};

export class WireError extends Error {
  constructor(public readonly code: string, message: string, public readonly detail: ErrorDetail = {}) {
    super(message);
    this.name = 'WireError';
  }
}

export const ID_PATTERN = /^[A-Z0-9][A-Z0-9-]{0,31}$/;
export const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new WireError('FIELD', '编号须为 1 至 32 个大写字母、数字或短横线，且以字母或数字开头', { field });
  }
  return value;
}

export function quantity(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new WireError('FIELD', `数值须为 ${min} 至 ${max} 的整数`, { field });
  }
  return value;
}

export function digestHex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) {
    throw new WireError('FIELD', '摘要须为 64 位小写十六进制字符', { field });
  }
  return value;
}

export function object(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new WireError('FIELD', '需要对象', { field });
  }
  return value as Record<string, unknown>;
}

export function array(value: unknown, field: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new WireError('FIELD', `需要 ${min} 至 ${max} 项`, { field });
  }
  return value;
}

export class Reader {
  private cursor = 0;

  constructor(
    private readonly bytes: Buffer,
    private readonly base: number,
    private readonly frame?: number,
  ) {}

  detail(field: string, at = this.cursor): ErrorDetail {
    return {
      offset: this.base + at,
      ...(this.frame === undefined ? {} : { frame: this.frame }),
      field,
    };
  }

  take(size: number, field: string): Buffer {
    if (size > this.bytes.length - this.cursor) {
      throw new WireError('TRUNCATED_FIELD', '字段超出记录边界', this.detail(field));
    }
    const bytes = this.bytes.subarray(this.cursor, this.cursor + size);
    this.cursor += size;
    return bytes;
  }

  u8(field: string): number {
    return this.take(1, field).readUInt8();
  }

  u16(field: string): number {
    return this.take(2, field).readUInt16LE();
  }

  u32(field: string): number {
    return this.take(4, field).readUInt32LE();
  }

  number(field: string, width: 1 | 2 | 4, min: number, max: number): number {
    const detail = this.detail(field);
    const bytes = this.take(width, field);
    const n = bytes.readUIntLE(0, width);
    if (n < min || n > max) {
      throw new WireError('FIELD', `数值超出 ${min} 至 ${max}`, detail);
    }
    return n;
  }

  epoch(field: string): number {
    const detail = this.detail(field);
    const n = this.take(8, field).readBigUInt64LE();
    if (n < 1n || n > 253402300799999n) {
      throw new WireError('FIELD', '时间超出支持范围', detail);
    }
    return Number(n);
  }

  id(field: string): string {
    const detail = this.detail(field);
    const size = this.u8(field);
    if (size < 1 || size > 32) {
      throw new WireError('FIELD', '编号长度超出范围', detail);
    }
    const value = this.take(size, field).toString('latin1');
    if (!ID_PATTERN.test(value)) {
      throw new WireError('FIELD', '编号含非法字节', detail);
    }
    return value;
  }

  hash(field: string): string {
    return this.take(32, field).toString('hex');
  }

  end(field = 'record'): void {
    if (this.cursor !== this.bytes.length) {
      throw new WireError('FIELD_TRAILING_BYTES', '记录包含未声明的字节', this.detail(field));
    }
  }
}

export class Writer {
  private readonly chunks: Buffer[] = [];

  raw(bytes: Buffer): this {
    this.chunks.push(bytes);
    return this;
  }

  number(value: unknown, field: string, width: 1 | 2 | 4, min: number, max: number): this {
    const bytes = Buffer.alloc(width);
    bytes.writeUIntLE(quantity(value, field, min, max), 0, width);
    return this.raw(bytes);
  }

  u8(value: number): this {
    return this.number(value, 'uint8', 1, 0, 0xff);
  }

  u16(value: number): this {
    return this.number(value, 'uint16', 2, 0, 0xffff);
  }

  u32(value: number): this {
    return this.number(value, 'uint32', 4, 0, 0xffffffff);
  }

  id(value: unknown, field: string): this {
    const bytes = Buffer.from(identifier(value, field), 'ascii');
    return this.u8(bytes.length).raw(bytes);
  }

  hash(value: unknown, field: string): this {
    return this.raw(Buffer.from(digestHex(value, field), 'hex'));
  }

  epoch(value: unknown, field: string): this {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(quantity(value, field, 1, 253402300799999)));
    return this.raw(bytes);
  }

  finish(): Buffer {
    return Buffer.concat(this.chunks);
  }
}
