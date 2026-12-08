import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { WireError, identifier } from '../wire/fields.js';
import { MAX_PACKET_BYTES } from '../wire/envelope.js';
import { decodePacket } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from '../warehouse/database.js';
import { ingest, registerShipment } from '../warehouse/intake.js';
import { binDetail, cartonDetail, listShipment, loadDetail, shipmentSummary, type Collection } from '../warehouse/query.js';
import { cancelMerge, createMerge, listMerges, mergeDetail } from '../warehouse/merge.js';
import { cancelLoad, confirmRelease, issuedReceipt } from '../dispatch/release.js';
import { decodeReceipt } from '../dispatch/receipt.js';

type Payload = { status: number; result: unknown; binary?: never }
  | { status: number; binary: Buffer; result?: never };

const MAX_JSON_BYTES = 32 * 1024;
const DEFAULT_UPLOADS = 4;
const collections = new Set<Collection>(['bins', 'cartons', 'packets', 'loads']);
const decoder = new TextDecoder('utf-8', { fatal: true });

type Routes =
  | { type: 'health' }
  | { type: 'register' }
  | { type: 'packet'; inspect: boolean }
  | { type: 'summary'; shipment: string }
  | { type: 'list'; shipment: string; collection: Collection }
  | { type: 'bins'; shipment: string; bin: string }
  | { type: 'carton'; shipment: string; carton: string }
  | { type: 'merges'; shipment: string }
  | { type: 'merge'; shipment: string; merge: string; action: 'view' | 'cancel' }
  | { type: 'load'; shipment: string; load: string; action: 'view' | 'cancel' | 'release' | 'receipt' }
  | { type: 'verify' };

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function route(url: URL): Routes {
  if (url.pathname === '/health' || url.pathname === '/') return { type: 'health' };
  if (url.pathname === '/shipments') return { type: 'register' };
  if (url.pathname === '/packets') return { type: 'packet', inspect: false };
  if (url.pathname === '/packets/inspect') return { type: 'packet', inspect: true };
  if (url.pathname === '/receipts/verify') return { type: 'verify' };
  const [, root, rawShipment, group, child, final, ...extra] = url.pathname.split('/');
  if (root !== 'shipments' || !rawShipment || extra.length) {
    throw new RequestError(404, 'ROUTE', '没有此操作入口');
  }
  const shipment = identifier(rawShipment, 'shipment');
  if (group === undefined) return { type: 'summary', shipment };
  if (child === undefined && collections.has(group as Collection)) {
    return { type: 'list', shipment, collection: group as Collection };
  }
  if (group === 'cartons' && child && final === undefined) {
    return { type: 'carton', shipment, carton: identifier(child, 'carton') };
  }
  if (group === 'bins' && child && final === undefined) {
    return { type: 'bins', shipment, bin: identifier(child, 'binId') };
  }
  if (group === 'merges' && child === undefined && final === undefined) {
    return { type: 'merges', shipment };
  }
  if (group === 'merges' && child && final === undefined) {
    return { type: 'merge', shipment, merge: identifier(child, 'mergeId'), action: 'view' };
  }
  if (group === 'merges' && child && final === 'cancel') {
    return { type: 'merge', shipment, merge: identifier(child, 'mergeId'), action: 'cancel' };
  }
  if (group === 'loads' && child && (final === undefined || ['cancel', 'release', 'receipt'].includes(final))) {
    return {
      type: 'load',
      shipment,
      load: identifier(child, 'load'),
      action: (final ?? 'view') as 'view' | 'cancel' | 'release' | 'receipt',
    };
  }
  throw new RequestError(404, 'ROUTE', '没有此操作入口');
}

function ensureQuery(url: URL, keys: readonly string[]): void {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!keys.includes(key) || seen.has(key)) {
      throw new RequestError(400, 'QUERY', '查询参数未知或重复');
    }
    seen.add(key);
  }
}

function method(endpoint: Routes): 'GET' | 'POST' | 'GET_OR_POST' {
  if (endpoint.type === 'packet' || endpoint.type === 'verify' || endpoint.type === 'register') return 'POST';
  if (endpoint.type === 'load' && (endpoint.action === 'cancel' || endpoint.action === 'release')) return 'POST';
  if (endpoint.type === 'merge' && endpoint.action === 'cancel') return 'POST';
  if (endpoint.type === 'merges') return 'GET_OR_POST';
  return 'GET';
}

function respond(res: ServerResponse, payload: Payload, allow?: string): void {
  const { binary, result, status } = payload;
  const data = binary ?? Buffer.from(JSON.stringify(result) + '\n');
  res.writeHead(status, {
    'Content-Type': binary ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(allow ? { Allow: allow } : {}),
  });
  res.end(data);
}

function failure(error: unknown): Payload {
  if (error instanceof RequestError) {
    return { status: error.status, result: { code: error.code, message: error.message } };
  }
  if (error instanceof WireError) {
    return { status: 422, result: { code: error.code, message: error.message, detail: error.detail } };
  }
  if (error instanceof WarehouseError) {
    return { status: error.status, result: { code: error.code, message: error.message, detail: error.context } };
  }
  if (error instanceof Error && /\bdatabase is locked\b/i.test(error.message)) {
    return { status: 503, result: { code: 'DESK_BUSY', message: '台账正在办理其他事务' } };
  }
  return { status: 500, result: { code: 'INTERNAL', message: '仓储交接操作暂未完成' } };
}

function validateBodyHeaders(req: IncomingMessage, mime: string, max: number): void {
  const content = req.headers['content-type']?.split(';', 1)[0]?.trim();
  const encoding = req.headers['content-encoding'];
  if (content !== mime || (encoding !== undefined && encoding !== 'identity')) {
    throw new RequestError(415, 'MEDIA_TYPE', '请按入口规定的格式发送未压缩请求');
  }
  const size = req.headers['content-length'];
  if (size !== undefined && (!/^[0-9]+$/.test(size) || Number(size) > max)) {
    throw new RequestError(413, 'BODY_LIMIT', '请求超出入口接收预算');
  }
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new RequestError(400, 'BODY', '无法读取请求字节');
    received += chunk.length;
    if (received > max) {
      throw new RequestError(413, 'BODY_LIMIT', '请求超出入口接收预算');
    }
    chunks.push(chunk);
  }
  if (received === 0) throw new RequestError(400, 'EMPTY_BODY', '请求内容为空');
  return Buffer.concat(chunks, received);
}

function decodeJSON(bytes: Buffer): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw new RequestError(400, 'JSON', '请求不是有效的 UTF-8 JSON');
  }
}

function readOperation(endpoint: Routes, url: URL, db: WarehouseDatabase): Payload {
  switch (endpoint.type) {
    case 'health':
      return { status: 200, result: { status: 'ready', service: '柑橘装柜交接台' } };
    case 'summary':
      return { status: 200, result: shipmentSummary(db, endpoint.shipment) };
    case 'list':
      return { status: 200, result: listShipment(db, endpoint.shipment, endpoint.collection, url.searchParams) };
    case 'bins':
      return { status: 200, result: binDetail(db, endpoint.shipment, endpoint.bin) };
    case 'carton':
      return { status: 200, result: cartonDetail(db, endpoint.shipment, endpoint.carton) };
    case 'merges':
      return { status: 200, result: listMerges(db, endpoint.shipment, url.searchParams) };
    case 'merge':
      return { status: 200, result: mergeDetail(db, endpoint.shipment, endpoint.merge) };
    case 'load':
      return endpoint.action === 'receipt'
        ? { status: 200, binary: issuedReceipt(db, endpoint.shipment, endpoint.load) }
        : { status: 200, result: loadDetail(db, endpoint.shipment, endpoint.load) };
    default:
      throw new RequestError(405, 'METHOD', '使用该入口支持的方法');
  }
}

function writeOperation(endpoint: Routes, bytes: Buffer, db: WarehouseDatabase): Payload {
  switch (endpoint.type) {
    case 'packet': {
      if (endpoint.inspect) return { status: 200, result: decodePacket(bytes) };
      const result = ingest(db, bytes);
      return { status: result.outcome === 'duplicate' ? 200 : 201, result };
    }
    case 'verify':
      return { status: 200, result: decodeReceipt(bytes) };
    case 'register':
      return { status: 201, result: registerShipment(db, decodeJSON(bytes)) };
    case 'merges': {
      const result = createMerge(db, endpoint.shipment, decodeJSON(bytes));
      return { status: result.outcome === 'duplicate' ? 200 : 201, result };
    }
    case 'merge':
      if (endpoint.action === 'cancel') {
        return { status: 200, result: cancelMerge(db, endpoint.shipment, endpoint.merge, decodeJSON(bytes)) };
      }
      throw new RequestError(405, 'METHOD', '归并单查看请使用 GET 入口');
    case 'load': {
      const input = decodeJSON(bytes);
      if (endpoint.action === 'cancel') {
        return { status: 200, result: cancelLoad(db, endpoint.shipment, endpoint.load, input) };
      }
      const result = confirmRelease(db, endpoint.shipment, endpoint.load, input);
      return { status: result.outcome === 'released' ? 201 : 200, result };
    }
    default:
      throw new RequestError(405, 'METHOD', '使用该入口支持的方法');
  }
}

export function createQuayServer(db: WarehouseDatabase, maxUploads = DEFAULT_UPLOADS) {
  if (!Number.isSafeInteger(maxUploads) || maxUploads < 1 || maxUploads > 16) {
    throw new RangeError('上传并发上限须在 1 至 16 之间');
  }
  let uploads = 0;
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const endpoint = route(url);
    const supported = method(endpoint);
    const allowedMethods = supported === 'GET_OR_POST' ? ['GET', 'POST'] : [supported];
    if (!allowedMethods.includes(req.method ?? '')) {
      req.resume();
      respond(res, { status: 405, result: { code: 'METHOD', message: '使用该入口支持的方法' } },
        supported === 'GET_OR_POST' ? 'GET, POST' : supported);
      return;
    }
    ensureQuery(url, endpoint.type === 'list' || endpoint.type === 'merges' ? ['after', 'limit'] : []);
    if (req.method === 'GET') {
      respond(res, readOperation(endpoint, url, db));
      return;
    }
    const binary = endpoint.type === 'packet' || endpoint.type === 'verify';
    const budget = binary ? MAX_PACKET_BYTES : MAX_JSON_BYTES;
    validateBodyHeaders(req, binary ? 'application/octet-stream' : 'application/json', budget);
    if (uploads >= maxUploads) throw new RequestError(503, 'UPLOAD_BUSY', '接收通道已满，请稍后重传');
    uploads += 1;
    try {
      const result = writeOperation(endpoint, await readBody(req, budget), db);
      if (!res.destroyed) respond(res, result);
    } finally {
      uploads -= 1;
    }
  }
  const server = createServer({ requestTimeout: 15000, keepAliveTimeout: 3000, maxHeaderSize: 8192 }, (req, res) => {
    void handle(req, res).catch(error => {
      req.resume();
      if (!res.headersSent && !res.destroyed) respond(res, failure(error));
    });
  });
  server.headersTimeout = 10000;
  return server;
}

