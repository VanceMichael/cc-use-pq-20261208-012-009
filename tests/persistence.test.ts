import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WarehouseDatabase } from '../src/warehouse/database.js';
import { ingest, registerShipment } from '../src/warehouse/intake.js';
import { confirmRelease, issuedReceipt } from '../src/dispatch/release.js';
import { decodeReceipt } from '../src/dispatch/receipt.js';
import { encodePacket } from '../src/wire/packets.js';
import { registration, sorting, packing, loading, SHIPMENT, WINDOW_START } from '../src/scenario/orchard.js';

test('重开台账后签放回执逐字节一致，尾部错误从未留存为收件', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'citrus-persistence-'));
  const path = join(temporary, 'shipment.sqlite3');
  try {
    const first = new WarehouseDatabase(path);
    let receipt: Buffer;
    try {
      registerShipment(first, registration());
      ingest(first, encodePacket(sorting()));
      const packet = encodePacket(packing());
      assert.throws(() => ingest(first, packet.subarray(0, -2)), /字节不足/);
      assert.equal(first.all('SELECT * FROM packets').length, 1);
      ingest(first, packet);
      const load = ingest(first, encodePacket(loading()));
      const done = confirmRelease(first, SHIPMENT, load.packetId, {
        seal: 'SEAL-1', operator: 'GUARD-1', digest: load.digest, at: WINDOW_START + 500,
      });
      receipt = issuedReceipt(first, SHIPMENT, load.packetId);
      assert.equal(decodeReceipt(receipt).digest, done.digest);
    } finally {
      first.close();
    }
    const second = new WarehouseDatabase(path);
    try {
      const reopened = issuedReceipt(second, SHIPMENT, 'LP-1');
      assert.ok(reopened.equals(receipt));
      assert.equal(second.all('PRAGMA foreign_key_check').length, 0);
      assert.equal(second.all('SELECT * FROM packets').length, 3);
      assert.equal(second.all('SELECT * FROM releases').length, 1);
      assert.equal(ingest(second, encodePacket(loading())).outcome, 'duplicate');
    } finally {
      second.close();
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

