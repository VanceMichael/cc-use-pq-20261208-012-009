import { identifier, object, quantity, array, WireError } from '../wire/fields.js';
import { MAX_BIN_GRAMS, MAX_BIN_ITEMS, type SortPacket } from '../wire/packets.js';
import { WarehouseDatabase, WarehouseError } from './database.js';

// 两台设备对同一转运筐的称重可能有秤差；归并核对沿用装箱秤差量级。
const MERGE_TOLERANCE_GRAMS = 75;
const MIN_FRUIT_GRAMS = 45;
const MAX_FRUIT_GRAMS = 550;

export type MergeStatus = 'pending' | 'confirmed' | 'canceled';
export type MergeMemberState = 'expected' | 'linked';

export type MergeMemberInput = { deviceId: string; binId: string };

export type MergeInput = {
  mergeId: string;
  basketTag: string;
  operator: string;
  at: number;
  members: MergeMemberInput[];
  quotaCount?: number;
  quotaGrams?: number;
};

export type MergeResult = {
  outcome: 'confirmed' | 'pending' | 'duplicate';
  mergeId: string;
  status: MergeStatus;
  basketTag: string;
  quotaCount: number | null;
  quotaGrams: number | null;
  remainingCount: number | null;
  remainingGrams: number | null;
  pendingMembers: MergeMemberInput[];
};

type MergeRow = {
  shipment: string;
  id: string;
  status: MergeStatus;
  basket_tag: string;
  grade: 'A' | 'B' | 'C' | null;
  quota_count: number | null;
  quota_grams: number | null;
  remaining_count: number | null;
  remaining_grams: number | null;
  operator: string;
  requested_at: number;
  confirmed_at: number | null;
  canceled_at: number | null;
};

type MemberRow = {
  shipment: string;
  merge: string;
  bin: string;
  device: string;
  packet: string | null;
  state: MergeMemberState;
};

type BinProfile = {
  id: string;
  device: string;
  packet: string;
  grade: 'A' | 'B' | 'C';
  count: number;
  grams: number;
  issued_at: number;
};

type MemberView = MemberRow & {
  orchard: string | null;
  bin_grade: 'A' | 'B' | 'C' | null;
  bin_count: number | null;
  bin_grams: number | null;
  label_remaining_count: number | null;
  label_remaining_grams: number | null;
  packet_digest: string | null;
  packet_issued_at: number | null;
  consumed_count: number;
  consumed_grams: number;
};

function mergeError(
  code: string,
  message: string,
  context: Record<string, string | number> = {},
  status = 409,
): never {
  throw new WarehouseError(code, message, context, status);
}

export function parseMergeInput(input: unknown): MergeInput {
  const body = object(input, 'basketMerge');
  const mergeId = identifier(body.mergeId, 'mergeId');
  const basketTag = identifier(body.basketTag, 'basketTag');
  const operator = identifier(body.operator, 'operator');
  const at = quantity(body.at, 'at', 1, 253402300799999);
  const rawMembers = array(body.members, 'members', 2, 6);
  const members: MergeMemberInput[] = rawMembers.map((item) => {
    const member = object(item, 'mergeMember');
    return {
      deviceId: identifier(member.deviceId, 'deviceId'),
      binId: identifier(member.binId, 'binId'),
    };
  });
  const parsed: MergeInput = { mergeId, basketTag, operator, at, members };
  if (body.quotaCount !== undefined || body.quotaGrams !== undefined) {
    parsed.quotaCount = quantity(body.quotaCount, 'quotaCount', 1, MAX_BIN_ITEMS);
    parsed.quotaGrams = quantity(body.quotaGrams, 'quotaGrams', 1, MAX_BIN_GRAMS);
    if (body.quotaCount === undefined || body.quotaGrams === undefined) {
      throw new WireError('FIELD', '核对额度须同时提供果数与重量', { field: 'quotaGrams' });
    }
    if (parsed.quotaGrams < parsed.quotaCount * MIN_FRUIT_GRAMS
      || parsed.quotaGrams > parsed.quotaCount * MAX_FRUIT_GRAMS) {
      throw new WireError('FIELD', '核对额度的果重和果数组合超出分选范围', { field: 'quotaGrams' });
    }
  }
  return parsed;
}

function requireShipmentRow(db: WarehouseDatabase, shipmentId: string) {
  const shipment = db.one<{ id: string; opens_at: number; closes_at: number }>(
    'SELECT id, opens_at, closes_at FROM shipments WHERE id = ?', shipmentId,
  );
  if (!shipment) {
    mergeError('SHIPMENT_UNKNOWN', '出口批次未建档', { shipmentId: shipmentId }, 404);
  }
  return shipment;
}

function fetchBinProfile(db: WarehouseDatabase, shipmentId: string, binId: string): BinProfile | undefined {
  return db.one<BinProfile>(`
    SELECT b.id, p.device AS device, p.id AS packet, b.grade, b.count, b.grams, p.issued_at
    FROM bins b JOIN packets p ON p.shipment = b.shipment AND p.id = b.packet
    WHERE b.shipment = ? AND b.id = ?
  `, shipmentId, binId);
}

function consumedForBins(db: WarehouseDatabase, shipmentId: string, bins: readonly string[]) {
  if (bins.length === 0) return { count: 0, grams: 0 };
  const placeholders = bins.map(() => '?').join(',');
  const row = db.one<{ count: number | null; grams: number | null }>(
    `SELECT coalesce(sum(count), 0) AS count, coalesce(sum(grams), 0) AS grams
     FROM portions WHERE shipment = ? AND bin IN (${placeholders})`,
    shipmentId, ...bins,
  );
  return { count: row?.count ?? 0, grams: row?.grams ?? 0 };
}

// 身份核对：只有现场确认的实物筐牌与两份标签记录的果数/重量/等级一致，
// 才允许把两个原标签关联为同一份实物额度。编号相同但资料不符一律拒绝。
function verifyIdentity(
  linked: Array<{ member: MergeMemberInput; bin: BinProfile }>,
  quotaCount: number,
  quotaGrams: number,
): 'A' | 'B' | 'C' {
  const grade = linked[0]?.bin.grade;
  for (const { member, bin } of linked) {
    const context = { binId: member.binId, deviceId: member.deviceId };
    if (bin.grade !== grade) {
      mergeError('MERGE_IDENTITY_CONFLICT',
        '原标签等级不一致，同号但实际不同的筐不能归并',
        { ...context, recordedGrade: bin.grade, expectedGrade: grade ?? '' }, 422);
    }
    if (bin.count !== quotaCount) {
      mergeError('MERGE_IDENTITY_CONFLICT',
        '标签果数与现场核对的同一筐额度不符，同号但实际不同的筐不能归并',
        { ...context, recordedCount: bin.count, verifiedCount: quotaCount }, 422);
    }
    if (Math.abs(bin.grams - quotaGrams) > MERGE_TOLERANCE_GRAMS) {
      mergeError('MERGE_IDENTITY_CONFLICT',
        '标签重量与现场核对的同一筐额度超出秤差，同号但实际不同的筐不能归并',
        { ...context, recordedGrams: bin.grams, verifiedGrams: quotaGrams }, 422);
    }
  }
  return grade ?? 'A';
}

function sameMembers(a: MergeMemberInput[], rows: MemberRow[]): boolean {
  if (rows.length !== a.length) return false;
  const indexed = new Map(rows.map((row) => [`${row.device}\u0000${row.bin}`, row]));
  return a.every((member) => indexed.has(`${member.deviceId}\u0000${member.binId}`));
}

export function createMerge(db: WarehouseDatabase, shipmentId: string, input: unknown): MergeResult {
  const payload = parseMergeInput(input);
  return db.transaction(() => {
    const shipment = requireShipmentRow(db, shipmentId);
    if (payload.at < shipment.opens_at || payload.at > shipment.closes_at) {
      mergeError('OUTSIDE_WINDOW', '归并确认时间不在出口批次窗口内', {
        shipmentId, at: payload.at,
      });
    }
    const existing = db.one<MergeRow>(
      'SELECT * FROM basket_merges WHERE shipment = ? AND id = ?', shipmentId, payload.mergeId,
    );
    if (existing) {
      const existingMembers = db.all<MemberRow>(
        'SELECT * FROM basket_merge_members WHERE shipment = ? AND merge = ? ORDER BY bin',
        shipmentId, payload.mergeId,
      );
      const sameContent = existing.basket_tag === payload.basketTag
        && existing.operator === payload.operator
        && existing.requested_at === payload.at
        && (payload.quotaCount === undefined || existing.quota_count === payload.quotaCount)
        && (payload.quotaGrams === undefined || existing.quota_grams === payload.quotaGrams)
        && sameMembers(payload.members, existingMembers);
      if (!sameContent) {
        mergeError('MERGE_EXISTS', '归并单号已绑定不同的归并内容', { mergeId: payload.mergeId });
      }
      return {
        outcome: 'duplicate',
        mergeId: existing.id,
        status: existing.status,
        basketTag: existing.basket_tag,
        quotaCount: existing.quota_count,
        quotaGrams: existing.quota_grams,
        remainingCount: existing.remaining_count,
        remainingGrams: existing.remaining_grams,
        pendingMembers: existingMembers
          .filter((member) => member.state === 'expected')
          .map((member) => ({ deviceId: member.device, binId: member.bin })),
      };
    }

    const labelKeys = new Set(payload.members.map((member) => member.binId));
    if (labelKeys.size !== payload.members.length) {
      const duplicate = payload.members.find((member, index) =>
        payload.members.some((other, otherIndex) => otherIndex !== index && other.binId === member.binId));
      mergeError('MERGE_MEMBER_DUPLICATE', '同一归并单不能重复列示同一原标签',
        { binId: duplicate?.binId ?? '' }, 422);
    }

    for (const member of payload.members) {
      const device = db.one<{ role: string }>(
        'SELECT role FROM devices WHERE shipment = ? AND id = ?', shipmentId, member.deviceId,
      );
      if (!device) {
        mergeError('MERGE_DEVICE_UNKNOWN', '归并来源设备未在本批次登记',
          { deviceId: member.deviceId }, 422);
      }
      if (device.role !== 'sort') {
        mergeError('MERGE_DEVICE_ROLE', '归并来源须来自登记为分选的设备',
          { deviceId: member.deviceId, role: device.role }, 422);
      }
      const occupied = db.one<{ merge: string }>(`
        SELECT m.merge AS merge
        FROM basket_merge_members m JOIN basket_merges g ON g.shipment = m.shipment AND g.id = m.merge
        WHERE m.shipment = ? AND m.bin = ? AND g.status <> 'canceled'
      `, shipmentId, member.binId);
      if (occupied) {
        mergeError('MERGE_LABEL_LINKED', '原标签已属于另一张未撤销的归并单，不能重复关联',
          { binId: member.binId, mergeId: occupied.merge });
      }
    }

    const linked: Array<{ member: MergeMemberInput; bin: BinProfile }> = [];
    const expected: MergeMemberInput[] = [];
    for (const member of payload.members) {
      const bin = fetchBinProfile(db, shipmentId, member.binId);
      if (!bin) {
        expected.push(member);
        continue;
      }
      if (bin.device !== member.deviceId) {
        mergeError('MERGE_DEVICE_MISMATCH',
          '原标签的记录设备与归并列示设备不一致，须按原记录设备核对',
          { binId: member.binId, claimedDevice: member.deviceId, recordedDevice: bin.device }, 422);
      }
      if (payload.at < bin.issued_at) {
        mergeError('MERGE_TIME', '归并确认时间早于原标签分选记录时间',
          { binId: member.binId, confirmedAt: payload.at, recordedAt: bin.issued_at }, 422);
      }
      linked.push({ member, bin });
    }

    let quotaCount = payload.quotaCount ?? null;
    let quotaGrams = payload.quotaGrams ?? null;
    let grade: 'A' | 'B' | 'C' | null = null;
    if (quotaCount === null || quotaGrams === null) {
      if (linked.length === 0) {
        throw new WireError('FIELD', '所有来源标签均未入账时，归并核对须提交实物额度', { field: 'quotaCount' });
      }
      const first = linked[0]!.bin;
      const derived = verifyIdentity(linked, first.count, first.grams);
      quotaCount = first.count;
      quotaGrams = first.grams;
      grade = derived;
    } else {
      grade = linked.length > 0 ? verifyIdentity(linked, quotaCount, quotaGrams) : null;
    }

    const allLinked = expected.length === 0;
    let remainingCount: number | null = null;
    let remainingGrams: number | null = null;
    if (allLinked) {
      const consumed = consumedForBins(db, shipmentId, payload.members.map((member) => member.binId));
      if (consumed.count > quotaCount || consumed.grams > quotaGrams
        || (consumed.count === 0) !== (consumed.grams === 0)) {
        mergeError('MERGE_OVER_CONSUMED',
          '归并前各原标签已装出的份额超过核对的同一份实物额度，须先按原标签追查已装箱来源',
          {
            quotaCount, quotaGrams,
            consumedCount: consumed.count, consumedGrams: consumed.grams,
          });
      }
      remainingCount = quotaCount - consumed.count;
      remainingGrams = quotaGrams - consumed.grams;
    }

    db.sql.prepare(`
      INSERT INTO basket_merges
        (shipment, id, status, basket_tag, grade, quota_count, quota_grams,
         remaining_count, remaining_grams, operator, requested_at, confirmed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      shipmentId, payload.mergeId, allLinked ? 'confirmed' : 'pending', payload.basketTag,
      grade, quotaCount, quotaGrams, remainingCount, remainingGrams,
      payload.operator, payload.at, allLinked ? payload.at : null,
    );
    const insertMember = db.sql.prepare(`
      INSERT INTO basket_merge_members (shipment, merge, bin, device, packet, state)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const { member, bin } of linked) {
      insertMember.run(shipmentId, payload.mergeId, member.binId, member.deviceId, bin.packet, 'linked');
    }
    for (const member of expected) {
      insertMember.run(shipmentId, payload.mergeId, member.binId, member.deviceId, null, 'expected');
    }

    return {
      outcome: allLinked ? 'confirmed' : 'pending',
      mergeId: payload.mergeId,
      status: allLinked ? 'confirmed' : 'pending',
      basketTag: payload.basketTag,
      quotaCount,
      quotaGrams,
      remainingCount,
      remainingGrams,
      pendingMembers: expected,
    };
  });
}

export function listMerges(db: WarehouseDatabase, shipmentId: string, params: URLSearchParams) {
  const after = params.has('after') ? identifier(params.get('after'), 'after') : '';
  const limit = params.get('limit');
  if (limit !== null && !/^[1-9][0-9]{0,2}$/.test(limit)) {
    throw new WarehouseError('PAGE_LIMIT', '每页条数须使用 1 至 100 的十进制整数', {}, 422);
  }
  const pageSize = limit === null ? 25 : quantity(Number(limit), 'limit', 1, 100);
  return db.transaction(() => {
    const shipment = db.one('SELECT 1 FROM shipments WHERE id = ?', shipmentId);
    if (!shipment) {
      mergeError('SHIPMENT_UNKNOWN', '出口批次未建档', { shipmentId }, 404);
    }
    const entries = db.all<MergeRow & { member_count: number; pending_count: number }>(`
      SELECT g.*,
             (SELECT count(*) FROM basket_merge_members m
               WHERE m.shipment = g.shipment AND m.merge = g.id) AS member_count,
             (SELECT count(*) FROM basket_merge_members m
               WHERE m.shipment = g.shipment AND m.merge = g.id AND m.state = 'expected') AS pending_count
      FROM basket_merges g
      WHERE g.shipment = ? AND g.id > ? ORDER BY g.id LIMIT ?
    `, shipmentId, after, pageSize + 1);
    const more = entries.length > pageSize;
    const items = entries.slice(0, pageSize);
    return { items, next: more ? items[items.length - 1]!.id : null };
  }, true);
}

export function mergeDetail(db: WarehouseDatabase, shipmentId: string, mergeId: string) {
  return db.transaction(() => {
    const merge = db.one<MergeRow>(
      'SELECT * FROM basket_merges WHERE shipment = ? AND id = ?', shipmentId, mergeId,
    );
    if (!merge) {
      mergeError('MERGE_NOT_FOUND', '归并确认单尚未登记', { shipmentId, mergeId }, 404);
    }
    const members = db.all<MemberView>(`
      SELECT m.*, b.orchard, b.grade AS bin_grade, b.count AS bin_count, b.grams AS bin_grams,
             b.remaining_count AS label_remaining_count,
             b.remaining_grams AS label_remaining_grams,
             p.digest AS packet_digest, p.issued_at AS packet_issued_at,
             coalesce((SELECT sum(s.count) FROM portions s
               WHERE s.shipment = m.shipment AND s.bin = m.bin), 0) AS consumed_count,
             coalesce((SELECT sum(s.grams) FROM portions s
               WHERE s.shipment = m.shipment AND s.bin = m.bin), 0) AS consumed_grams
      FROM basket_merge_members m
      LEFT JOIN bins b ON b.shipment = m.shipment AND b.id = m.bin
      LEFT JOIN packets p ON p.shipment = m.shipment AND p.id = m.packet
      WHERE m.shipment = ? AND m.merge = ? ORDER BY m.bin
    `, shipmentId, mergeId);
    const totals = members.reduce((acc, member) => ({
      consumedCount: acc.consumedCount + member.consumed_count,
      consumedGrams: acc.consumedGrams + member.consumed_grams,
    }), { consumedCount: 0, consumedGrams: 0 });
    const pendingMembers = members
      .filter((member) => member.state === 'expected')
      .map((member) => ({ deviceId: member.device, binId: member.bin }));
    return { merge, members, totals, pendingMembers };
  }, true);
}

export function cancelMerge(db: WarehouseDatabase, shipmentId: string, mergeId: string, input: unknown): {
  outcome: 'canceled' | 'duplicate';
  mergeId: string;
  canceledAt: number;
} {
  const body = object(input, 'mergeCancellation');
  const operator = identifier(body.operator, 'operator');
  const at = quantity(body.at, 'at', 1, 253402300799999);
  return db.transaction(() => {
    const shipment = requireShipmentRow(db, shipmentId);
    const merge = db.one<MergeRow>(
      'SELECT * FROM basket_merges WHERE shipment = ? AND id = ?', shipmentId, mergeId,
    );
    if (!merge) {
      mergeError('MERGE_NOT_FOUND', '归并确认单尚未登记', { shipmentId, mergeId }, 404);
    }
    if (merge.status === 'canceled') {
      if (merge.canceled_at !== at || merge.operator !== operator) {
        mergeError('MERGE_CANCEL_CONFLICT', '归并单已有不同的撤销经办或时间', { mergeId });
      }
      return { outcome: 'duplicate', mergeId, canceledAt: merge.canceled_at ?? at };
    }
    if (merge.status === 'confirmed') {
      mergeError('MERGE_CONFIRMED_IMMUTABLE',
        '已核对生效的归并单不能撤销；其各原标签的箱来源仍按原记录保留', { mergeId });
    }
    if (at < merge.requested_at) {
      mergeError('MERGE_TIME', '撤销时间早于归并确认时间', { mergeId, at, requestedAt: merge.requested_at }, 422);
    }
    if (at < shipment.opens_at || at > shipment.closes_at) {
      mergeError('OUTSIDE_WINDOW', '撤销时间不在出口批次窗口内', { shipmentId, at });
    }
    db.sql.prepare('UPDATE basket_merges SET status = ?, canceled_at = ? WHERE shipment = ? AND id = ?')
      .run('canceled', at, shipmentId, mergeId);
    return { outcome: 'canceled', mergeId, canceledAt: at };
  });
}

/**
 * 分选包入账后，把新到的原标签补传到仍在等待该来源的归并单。
 * 全部来源到齐且资料核对一致时，归并生效并初始化唯一实物额度余额；
 * 资料冲突时抛出业务错误，整个分选事务回滚，补传记录不会被半入账。
 */
export function linkSortPacket(db: WarehouseDatabase, shipmentId: string, packet: SortPacket): void {
  for (const bin of packet.bins) {
    const pendingMember = db.one<MemberRow & { merge_status: MergeStatus; requested_at: number }>(`
      SELECT m.*, g.status AS merge_status, g.requested_at
      FROM basket_merge_members m JOIN basket_merges g ON g.shipment = m.shipment AND g.id = m.merge
      WHERE m.shipment = ? AND m.bin = ? AND m.device = ? AND m.state = 'expected' AND g.status = 'pending'
    `, shipmentId, bin.id, packet.deviceId);
    if (!pendingMember) continue;
    if (packet.issuedAt > pendingMember.requested_at) {
      mergeError('MERGE_TIME', '补传标签的分选时间晚于归并确认时间，不能按旧记录补关联', {
        binId: bin.id, recordedAt: packet.issuedAt, requestedAt: pendingMember.requested_at,
      }, 422);
    }
    db.sql.prepare(`
      UPDATE basket_merge_members SET state = 'linked', packet = ?
      WHERE shipment = ? AND merge = ? AND bin = ?
    `).run(packet.packetId, shipmentId, pendingMember.merge, bin.id);

    const mergeId = pendingMember.merge;
    const waiting = db.one<{ waiting: number }>(`
      SELECT count(*) AS waiting FROM basket_merge_members
      WHERE shipment = ? AND merge = ? AND state = 'expected'
    `, shipmentId, mergeId);
    if ((waiting?.waiting ?? 1) > 0) continue;

    const merge = db.one<MergeRow>(
      'SELECT * FROM basket_merges WHERE shipment = ? AND id = ?', shipmentId, mergeId,
    );
    if (!merge || merge.status !== 'pending') continue;
    const members = db.all<MemberRow>(
      'SELECT * FROM basket_merge_members WHERE shipment = ? AND merge = ? ORDER BY bin',
      shipmentId, mergeId,
    );
    const linkedBins: Array<{ member: MergeMemberInput; bin: BinProfile }> = [];
    for (const member of members) {
      const profile = fetchBinProfile(db, shipmentId, member.bin);
      if (!profile) {
        mergeError('MERGE_SOURCE_MISSING', '归并来源标签在台账中缺失', { binId: member.bin });
      }
      linkedBins.push({ member: { deviceId: member.device, binId: member.bin }, bin: profile });
    }
    if (merge.quota_count === null || merge.quota_grams === null) {
      mergeError('MERGE_QUOTA_MISSING', '归并单缺少已核对的实物额度', { mergeId }, 500);
    }
    const grade = verifyIdentity(linkedBins, merge.quota_count, merge.quota_grams);
    const consumed = consumedForBins(db, shipmentId, members.map((member) => member.bin));
    if (consumed.count > merge.quota_count || consumed.grams > merge.quota_grams
      || (consumed.count === 0) !== (consumed.grams === 0)) {
      mergeError('MERGE_OVER_CONSUMED',
        '补传来源到齐后，各原标签已装出份额超过核对的同一实物额度，须先追查已装箱来源',
        {
          mergeId,
          quotaCount: merge.quota_count, quotaGrams: merge.quota_grams,
          consumedCount: consumed.count, consumedGrams: consumed.grams,
        });
    }
    db.sql.prepare(`
      UPDATE basket_merges
      SET status = 'confirmed', grade = ?, confirmed_at = ?,
          remaining_count = ?, remaining_grams = ?
      WHERE shipment = ? AND id = ? AND status = 'pending'
    `).run(
      grade, merge.requested_at,
      merge.quota_count - consumed.count, merge.quota_grams - consumed.grams,
      shipmentId, mergeId,
    );
  }
}

export type ConfirmedMergeBalance = {
  mergeId: string;
  remainingCount: number;
  remainingGrams: number;
};

// 装箱扣减时解析原标签所属的、已核对生效的归并额度；未归并或仅待确认时返回 undefined。
export function findConfirmedMerge(db: WarehouseDatabase, shipmentId: string, binId: string):
ConfirmedMergeBalance | undefined {
  const row = db.one<{ merge_id: string; remaining_count: number; remaining_grams: number }>(`
    SELECT g.id AS merge_id, g.remaining_count AS remaining_count, g.remaining_grams AS remaining_grams
    FROM basket_merge_members m JOIN basket_merges g ON g.shipment = m.shipment AND g.id = m.merge
    WHERE m.shipment = ? AND m.bin = ? AND g.status = 'confirmed'
  `, shipmentId, binId);
  if (!row) return undefined;
  return {
    mergeId: row.merge_id,
    remainingCount: row.remaining_count,
    remainingGrams: row.remaining_grams,
  };
}

export function debitConfirmedMerge(
  db: WarehouseDatabase,
  shipmentId: string,
  merge: ConfirmedMergeBalance,
  count: number,
  grams: number,
): ConfirmedMergeBalance {
  const remainingCount = merge.remainingCount - count;
  const remainingGrams = merge.remainingGrams - grams;
  if (remainingCount < 0 || remainingGrams < 0
    || (remainingCount === 0) !== (remainingGrams === 0)) {
    mergeError('MERGE_BALANCE',
      '归并后的装箱只能消耗已核对的同一份实物额度',
      {
        mergeId: merge.mergeId,
        availableCount: merge.remainingCount,
        availableGrams: merge.remainingGrams,
        requestedCount: count,
        requestedGrams: grams,
      });
  }
  db.sql.prepare(`
    UPDATE basket_merges SET remaining_count = ?, remaining_grams = ?
    WHERE shipment = ? AND id = ?
  `).run(remainingCount, remainingGrams, shipmentId, merge.mergeId);
  return { mergeId: merge.mergeId, remainingCount, remainingGrams };
}
