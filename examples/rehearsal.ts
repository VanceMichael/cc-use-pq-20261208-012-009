import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WarehouseDatabase } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import { SHIPMENT, WINDOW_START, registration, sorting, packing, loading } from '../src/scenario/orchard.js';

const directory = mkdtempSync(join(tmpdir(), 'citrus-quay-'));
const file = join(directory, 'warehouse.sqlite3');
try {
  const db = new WarehouseDatabase(file);
  try {
    registerShipment(db, registration());
    const sort = encodePacket(sorting());
    assert.equal(ingest(db, sort).outcome, 'accepted');
    const pack = encodePacket(packing());
    assert.throws(() => ingest(db, pack.subarray(0, -3)));
    assert.equal(db.one<{ packed: number }>('SELECT count(*) AS packed FROM cartons WHERE shipment = ?', SHIPMENT)?.packed, 0);
    assert.equal(ingest(db, pack).outcome, 'accepted');
    const load = ingest(db, encodePacket(loading()));
    assert.equal(load.records, 2);
    assert.equal(confirmRelease(db, SHIPMENT, 'LP-1', {
      digest: load.digest, seal: 'SEAL-1', operator: 'GUARD-1', at: WINDOW_START + 400,
    }).outcome, 'released');
  } finally {
    db.close();
  }
  const reopened = new WarehouseDatabase(file);
  try {
    const { receipt } = decodeReceipt(issuedReceipt(reopened, SHIPMENT, 'LP-1'));
    assert.deepEqual(receipt.cartons.map(item => item.cartonId), ['BOX-A','BOX-B']);
    assert.equal(receipt.grams, 7200);
    console.log('损坏装箱包已隔离，合规重传完成扣账，两箱签放回执可在重启后核验');
  } finally {
    reopened.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}

