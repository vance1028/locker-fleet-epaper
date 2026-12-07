import test from 'node:test';
import assert from 'node:assert/strict';
import { HandoverEngine, DomainError } from '../src/domain.mjs';
import { loadFixture, replayEvent } from './helpers.mjs';

const fixture = await loadFixture();

function miniStation(overrides = {}) {
  return {
    parameters: {
      cabinet: {
        north: { bays: ['n1', 'n2'], display: 'old7', canSplit: false },
        east: { bays: ['e1', 'e2'], display: 'new8', canSplit: true },
      },
      around: { longBays: ['n1', 'n2'], borrowerOldCanConfirmMove: true, moveConfirmLatest: 25 },
      ...overrides,
    },
    devices: [['old-screen', 'line', 6], ['new-screen', 'binary', 8], ['latch', 'udp', 4], ['console', 'binary', 9]],
  };
}

function displayObs(screen, body, position = 1, device = 'old-screen', boot = 6) {
  return { device, boot, position, kind: 'display', body: { screen, zone: 'full', generation: boot, optical: true, at: 1, ...body }, at: body.at ?? 1 };
}

test('旧屏历史页经光学回读确认，并永久绑定 old-A/spanner-7/n1/seat17', () => {
  const e = new HandoverEngine(fixture);
  replayEvent(e, fixture, 0); // t=1 old7 seat17 optical=true
  const seed = e.instructions.find((i) => i.id === 'seed-old-A-seat17');
  assert.equal(seed.status, 'confirmed');
  assert.equal(seed.opticalConfirmedAt, 1);
  const auth = e.authorizations.get(seed.authorizationId);
  assert.equal(auth.opticalConfirmed, true);
  assert.equal(e.slotIndex.get(auth.slot), auth.id);

  replayEvent(e, fixture, 1); // t=5 terminal left pickup old-A n1 actual=false
  const hist = e.pickupHistory('old-A');
  assert.equal(hist.selected.assetId, 'spanner-7');
  assert.equal(hist.selected.terminal, 'left');
  assert.equal(hist.selected.bay, 'n1');
  assert.equal(hist.selected.actual, false);
  assert.equal(hist.selected.direction.screenId, 'old7');
  assert.equal(hist.selected.direction.pageId, 'seat17');
  assert.equal(hist.selected.direction.bay, 'n1');
});

test('冷天 optical=false 只记为当前不可读，不改写已确认的历史选择', () => {
  const e = new HandoverEngine(fixture);
  replayEvent(e, fixture, 0); // t=1 确认
  replayEvent(e, fixture, 1); // t=5 选择快照
  const snapshotBefore = JSON.stringify(e.pickupHistory('old-A').selected.direction);
  replayEvent(e, fixture, 3); // t=17 同页 optical=false
  const hist = e.pickupHistory('old-A');
  assert.equal(JSON.stringify(hist.selected.direction), snapshotBefore);
  const seed = e.instructions.find((i) => i.id === 'seed-old-A-seat17');
  assert.equal(seed.status, 'confirmed'); // 历史确认不被回退
  assert.equal(seed.opticalConfirmedAt, 1);
  assert.equal(e.screens.get('old7').health, 'cold');
  assert.equal(seed.readbacks.at(-1).optical, false);
});

test('同一旧整页位置不能同时授权两位领用者；新屏分区槽位相互独立', () => {
  const e = new HandoverEngine(miniStation());
  e.registerIntake({ assetId: 'a1', receiptId: 'r1' });
  e.registerIntake({ assetId: 'a2', receiptId: 'r2' });
  const d1 = e.direct({ receiptId: 'r1', bayId: 'n1', terminal: 't1' });
  assert.equal(d1.command.message.op, 'display');
  assert.throws(
    () => e.direct({ receiptId: 'r2', bayId: 'n1', terminal: 't2' }),
    (err) => err instanceof DomainError && err.code === 'DOUBLE_AUTHORIZATION',
  );
  // 同一回执的换格指示允许（旧授权将在迁移完成后释放）。
  assert.doesNotThrow(() => e.direct({ receiptId: 'r1', bayId: 'n1' }));

  // 老整页屏可以用一整页写明长格的某一部分（屏幕级槽位），但第二笔分段指示会撞同一槽位。
  const seg1 = e.direct({ receiptId: 'r1', bayId: 'n1', segment: 'a' });
  assert.equal(seg1.instruction.zone, 'full');
  assert.throws(
    () => e.direct({ receiptId: 'r2', bayId: 'n1', segment: 'b' }),
    (err) => err.code === 'DOUBLE_AUTHORIZATION',
  );
  // 新屏按 zone/段独立指认两笔。
  const z1 = e.direct({ receiptId: 'r1', bayId: 'e1', segment: 'a' });
  const z2 = e.direct({ receiptId: 'r2', bayId: 'e1', segment: 'b' });
  assert.notEqual(z1.authorization.slot, z2.authorization.slot);
});

test('组别规划：老屏长格双部分只能成一笔自助，另一笔建议纸屏/换格/等候；新屏可两笔', () => {
  const e = new HandoverEngine(miniStation());
  e.registerIntake({ assetId: 'g1', receiptId: 'gr1' });
  e.registerIntake({ assetId: 'g2', receiptId: 'gr2' });

  const oldGroup = e.planGroup({ members: [
    { receiptId: 'gr1', bayId: 'n1', segment: 'a' },
    { receiptId: 'gr2', bayId: 'n1', segment: 'b' },
  ] });
  assert.equal(oldGroup.completable.length, 0);
  const second = oldGroup.blocked.find((b) => b.receiptId === 'gr2');
  assert.ok(second.codes.includes('OLD_FULL_SCREEN_CANNOT_INDEPENDENTLY_DIRECT_TWO') || second.codes.includes('DOUBLE_AUTHORIZATION'));
  assert.match(second.action, /paper|zone|counter|transfer|wait/);
  assert.equal(oldGroup.policy.moveConfirmLatest, 25);

  const newGroup = e.planGroup({ members: [
    { receiptId: 'gr1', bayId: 'e1', segment: 'a' },
    { receiptId: 'gr2', bayId: 'e1', segment: 'b' },
  ] });
  assert.deepEqual(newGroup.completable.sort(), ['gr1', 'gr2']);
  assert.equal(newGroup.blocked.length, 0);
});

test('纸质临时屏过了有效期不得再作为指示依据', () => {
  const e = new HandoverEngine(fixture);
  const cover = e.placeCover({ screenId: 'old7', paperNumber: 1, from: 16, until: 42 });
  e.registerIntake({ assetId: 'late-item', receiptId: 'late-r' });
  e.clock = 43;
  assert.throws(
    () => e.direct({ receiptId: 'late-r', bayId: 'n1', surface: 'paper', coverId: cover.cover.id }),
    (err) => err.code === 'COVER_EXPIRED',
  );
});

test('刷新请求被收到确认但光学回读是旧内容时，指示不得确认', () => {
  const e = new HandoverEngine(miniStation());
  e.registerIntake({ assetId: 'a1', receiptId: 'r1' });
  const d = e.direct({ receiptId: 'r1', bayId: 'e1' });
  // 设备只回报 received（由 service 层 markCommandAck），这里直接来一条光学旧页。
  e.ingestObservation({
    device: 'new-screen', boot: 8, position: 1, kind: 'display',
    body: { screen: 'new8', zone: 'e1', generation: 8, current: 'old-page', optical: true, at: 10 }, at: 10,
  });
  const instr = e.instructions.find((i) => i.id === d.instruction.id);
  assert.equal(instr.status, 'stale-display');
  assert.equal(e.screens.get('new8').health, 'frozen');
  const auth = e.authorizations.get(d.authorization.id);
  assert.notEqual(auth.state, 'active');
  // 随后正确页光学回读成功，才激活授权。
  e.ingestObservation({
    device: 'new-screen', boot: 8, position: 2, kind: 'display',
    body: { screen: 'new8', zone: 'e1', generation: 9, current: d.instruction.pageId, optical: true, at: 11 }, at: 11,
  });
  assert.equal(instr.status, 'confirmed');
  assert.equal(e.authorizations.get(d.authorization.id).state, 'active');
});

test('历史扫码不能充当新借件的移出凭据；缺新鲜证据时完成被拒', () => {
  const e = new HandoverEngine(miniStation());
  e.registerIntake({ assetId: 'tool-x', receiptId: 'r-x' });
  // 很早的一次 actual=true 巡检扫码（旧事实）。
  e.ingestObservation({
    device: 'console', boot: 9, position: 1, kind: 'pickup',
    body: { terminal: 'old-t', receipt: 'r-x', asset: 'tool-x', bay: 'e1', actual: true, at: 10 }, at: 10,
  });
  // 会话前托盘证明在件。
  e.ingestObservation({
    device: 'latch', boot: 4, position: 1, kind: 'tray',
    body: { bay: 'e1', weight: 2.1, tags: ['tool-x'], at: 11 }, at: 11,
  });
  const d = e.direct({ receiptId: 'r-x', bayId: 'e1' });
  e.ingestObservation({
    device: 'new-screen', boot: 8, position: 1, kind: 'display',
    body: { screen: 'new8', zone: 'e1', generation: 8, current: d.instruction.pageId, optical: true, at: 12 }, at: 12,
  });
  const intent = e.startPickup({ receiptId: 'r-x', terminal: 'new-t' });
  const removalCheck = intent.decision.checks.find((c) => c.name === 'fresh-removal-proof');
  assert.equal(removalCheck.ok, false);
  assert.throws(
    () => e.completePickup({ receiptId: 'r-x' }),
    (err) => err.code === 'PICKUP_GATES_NOT_MET' && err.details.blockers.some((b) => b.code === 'FRESH_REMOVAL_PROOF'),
  );
  // 本次交易之后的空盘读数才是有效移出证明。
  e.ingestObservation({
    device: 'latch', boot: 4, position: 2, kind: 'tray',
    body: { bay: 'e1', weight: 0, tags: [], at: 13 }, at: 13,
  });
  const done = e.completePickup({ receiptId: 'r-x' });
  assert.equal(done.record.status, 'completed');
  assert.equal(done.record.evidence.removal.source, 'tray-absence');
  assert.equal(e.receipts.get('r-x').status, 'picked-up');
});

test('换格闸门顺序：终端确认/纸屏核验/目标实物/源清空缺一不可，齐了才释放原格', () => {
  const e = new HandoverEngine(fixture);
  replayEvent(e, fixture, 0); // t=1 历史页确认
  replayEvent(e, fixture, 2); // t=11 n1 托盘有 spanner
  e.placeCover({ screenId: 'old7', paperNumber: 1, from: 16, until: 42 });
  const tr = e.requestTransfer({ receiptId: 'old-A', toBay: 'e1', terminal: 'left' });
  const t = e.transfers.get(tr.transfer.id);
  assert.equal(t.gates.sourcePhysicalEvidence, true); // t=11 历史在件
  assert.equal(t.gates.targetCapable, true);
  assert.equal(t.gates.releaseAllowed, false);

  // 目标屏正确页光学确认（用下发指示的 pageId 作为回读 current）。
  const targetInstr = e.instructions.find((i) => i.id === t.instructionId);
  e.ingestObservation({
    device: 'new-screen', boot: 8, position: 2, kind: 'display',
    body: { screen: 'new8', zone: 'e1', generation: 8, current: targetInstr.pageId, optical: true, at: 18 }, at: 18,
  });
  assert.equal(e.transfers.get(t.id).gates.targetDirectionConfirmed, true);

  // t=23 move-received（fixture 事件）。
  replayEvent(e, fixture, 5);
  assert.equal(e.transfers.get(t.id).gates.terminalConfirmed, true);
  assert.equal(e.transfers.get(t.id).terminalConfirmedAt, 23);

  // 纸屏遮住旧屏的光学核验。
  e.ingestObservation(displayObs('old7', { current: 'paper-1', optical: true, cover: 1, at: 24 }, 4, 'old-screen', 6));
  assert.equal(e.covers.get([...e.covers.keys()][0]).verified, true);
  assert.equal(e.transfers.get(t.id).gates.coverVerified, true);

  // t=26 门（无 unlock 命令 → bootConsistent=false，门只是佐证）。
  replayEvent(e, fixture, 6);
  assert.equal(e.lockEvents.at(-1).bootConsistent, false);

  // t=30 目标托盘有件，源尚未清空 → 仍不能释放。
  replayEvent(e, fixture, 7);
  assert.equal(e.transfers.get(t.id).gates.physicalMoved, true);
  assert.equal(e.transfers.get(t.id).status, 'in-progress');
  assert.throws(
    () => e.assertBayReassignable('n1', { receiptId: 'loan-new-L' }),
    (err) => err.code === 'BAY_NOT_REASSIGNABLE',
  );

  // t=31 源空盘 → 全部闸门齐 → 迁移完成、旧 n1 授权释放。
  e.ingestObservation({
    device: 'latch', boot: 4, position: 5, kind: 'tray',
    body: { bay: 'n1', weight: 0, tags: [], at: 31 }, at: 31,
  });
  const done = e.transfers.get(t.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.gates.releaseAllowed, true);
  assert.doesNotThrow(() => e.assertBayReassignable('n1', { receiptId: 'loan-new-L' }));
  const oldAuth = [...e.authorizations.values()].find((a) => a.receiptId === 'old-A' && a.bay === 'n1');
  assert.equal(oldAuth.state, 'released');
});

test('中心对账把旧扫码/旧格位标为 stale，把无本地证据的已领标记为 conflict', () => {
  const e = new HandoverEngine(fixture);
  replayEvent(e, fixture, 0);
  replayEvent(e, fixture, 1); // old-A 选择 n1/old7
  const report = e.buildReconciliation({
    pickups: [
      { receipt: 'old-A', asset: 'spanner-7', bay: 'n1', screen: 'old7', actual: false, kind: 'old-scan', at: 5 },
      { receipt: 'ghost', asset: 'ghost-item', bay: 'n2', completed: true, at: 40 },
    ],
  });
  const oldA = report.items.find((i) => i.receiptId === 'old-A');
  assert.equal(oldA.status, 'stale');
  assert.ok(oldA.reasons.join('；').includes('旧事实'));
  const ghost = report.items.find((i) => i.receiptId === 'ghost');
  assert.equal(ghost.status, 'conflict');
  assert.ok(report.crossChecks);
});

test('长件不能分配到非长格 e1；分配方案给出阻断码', () => {
  const e = new HandoverEngine(miniStation());
  e.registerIntake({ assetId: 'new-L', size: 'long', receiptId: 'loan-new-L' });
  const plan = e.planAllocation({ assetId: 'new-L' });
  const e1 = plan.options.find((o) => o.bayId === 'e1');
  assert.ok(e1.blockers.includes('LONG_BAY_REQUIRED'));
  const n1 = plan.options.find((o) => o.bayId === 'n1');
  assert.equal(n1.free, true);
  assert.equal(plan.recommended, 'n1');
});

test('台账快照可序列化并恢复', () => {
  const e = new HandoverEngine(fixture);
  replayEvent(e, fixture, 0);
  const json = JSON.stringify(e.snapshot());
  const e2 = new HandoverEngine(fixture);
  assert.equal(e2.loadSnapshot(JSON.parse(json)), true);
  assert.equal(e2.clock, 1);
  assert.equal(e2.instructions.some((i) => i.id === 'seed-old-A-seat17' && i.status === 'confirmed'), true);
});
