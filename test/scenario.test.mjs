import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, advance, inject } from './helpers.mjs';

// 端到端复现题目主线：
// 历史旧屏指向 old-A/n1/seat17 → 冷天回读失败 → 纸屏兜底 → old-A 换格 e1
// （终端 move-received + 纸屏遮旧光学核验 + 锁代次 + 门 + 双托盘证据）
// → n1 释放给新长件 new-L，借纸屏明确指示 → 同一次新取件凭新鲜证据完成 → 历史不可变回看。
test('主线剧情：旧领取历史可查、换格闸门、纸屏指示新长件与 guarded 领取', async () => {
  const stack = await startStack({ ackTimeoutMs: 800 });
  const { svc, controller, station } = stack;
  const eng = svc.engine;
  const wait = (pred, label, timeoutMs = 6000) => svc.waitFor(pred, { label, timeoutMs });
  try {
    // ---- 1. 合成时间线 t=1 / 5 / 11：历史页确认、终端选择、n1 在件 ----
    await advance(controller, 1);
    await wait((e) => e.instructions.find((i) => i.id === 'seed-old-A-seat17')?.status === 'confirmed', 't=1 旧页光学确认');
    await advance(controller, 5);
    await wait((e) => e.selections.has('old-A'), 't=5 领取选择落账');
    await advance(controller, 11);
    await wait((e) => e.bays.get('n1')?.physical?.tags?.includes('spanner-7'), 't=11 n1 托盘在件');

    const hist0 = svc.pickupHistory('old-A');
    assert.equal(hist0.selected.assetId, 'spanner-7');
    assert.equal(hist0.selected.terminal, 'left');
    assert.equal(hist0.selected.bay, 'n1');
    assert.equal(hist0.selected.direction.screenId, 'old7');
    assert.equal(hist0.selected.direction.pageId, 'seat17');
    assert.equal(hist0.selected.actual, false);

    // ---- 2. 柜台拿新件号现场寄存 new-L（长件，by=39）----
    svc.registerIntake({ assetId: 'new-L', size: 'long', weight: 12.4, receiptId: 'loan-new-L' });
    const plan = svc.planAllocation({ assetId: 'new-L' });
    assert.ok(plan.options.find((o) => o.bayId === 'e1').blockers.includes('LONG_BAY_REQUIRED'));
    assert.ok(plan.options.find((o) => o.bayId === 'n1').long);

    // 柜台指定叙事中的长格 n1：此刻被旧领用权与实物双重保护，分配只能 blocked。
    const alloc = svc.allocate({ assetId: 'new-L', receiptId: 'loan-new-L', bayId: 'n1' });
    assert.equal(alloc.ready, false);
    assert.ok(alloc.assignment.blockers.includes('ACTIVE_DIRECTION'));
    assert.ok(alloc.assignment.blockers.includes('PHYSICALLY_OCCUPIED'));
    assert.throws(() => eng.assertBayReassignable('n1', { receiptId: 'loan-new-L' }), (err) => err.code === 'BAY_NOT_REASSIGNABLE');

    // ---- 3. t=17 冷天：old7 同页 optical=false（刷新确认与光学真相分离）----
    await advance(controller, 17);
    await wait((e) => e.screens.get('old7')?.health === 'cold', 't=17 旧屏冷慢/回读失败');

    // ---- 4. 放置 1 号临时可读纸屏，仅允许遮盖 old7，窗口 16..42 ----
    const cover = svc.placeCover({ screenId: 'old7', paperNumber: 1, from: 16, until: 42 });
    const coverId = cover.cover.id;
    assert.throws(
      () => svc.placeCover({ screenId: 'new8', paperNumber: 2 }),
      (err) => err.code === 'COVER_NOT_ALLOWED',
    );

    // ---- 5. 发起 old-A：n1 -> e1（服务真实下发新屏分区图 + 终端位置通知）----
    const tr = await svc.requestTransfer({ receiptId: 'old-A', toBay: 'e1', terminal: 'left' });
    const trId = tr.transfer.id;
    const targetInstr = eng.instructions.find((i) => i.id === tr.transfer.instructionId);
    await wait((e) => e.commandLog.some((c) => c.message.id === targetInstr.id && c.status === 'received'), '新屏 display 的 received 关联');

    // 屏端光学回读与下发页内容一致，才确认 e1 文字可用。
    await inject(controller, 'new-screen', 'display', {
      screen: 'new8', zone: 'e1', generation: 8, current: targetInstr.pageId, optical: true, at: 18,
    });
    await wait((e) => e.transfers.get(trId).gates.targetDirectionConfirmed, 'e1 分区指示光学确认');

    // ---- 6. advance 到 23：先回放 t=22 的 new8/spare 环境读数，再到 t=23 move-received ----
    await advance(controller, 23);
    await wait((e) => e.transfers.get(trId).gates.terminalConfirmed, 't=23 终端 move-received 确认新格');
    const t23 = eng.transfers.get(trId);
    assert.equal(t23.terminalConfirmedAt, 23);
    assert.ok(t23.terminalConfirmedAt <= station.parameters.around.moveConfirmLatest);
    // t=22 的 spare 是无主环境事实，不得冒充我们下发的页确认。
    assert.ok(eng.instructions.some((i) => i.source === 'device-observation' && i.pageId === 'spare'));

    // ---- 7. 纸屏实际遮住旧屏，由 display.optical 核验（at=24）----
    await inject(controller, 'old-screen', 'display', {
      screen: 'old7', zone: 'full', generation: 6, current: 'paper-cover-1', optical: true, cover: 1, at: 24,
    });
    await wait((e) => e.covers.get(coverId)?.verified === true, '纸屏遮旧光学核验');
    await wait((e) => e.transfers.get(trId).gates.coverVerified, '换格 cover 闸门');

    // ---- 8. 为迁移开 n1 离线锁（UDP），received 带锁代次 boot=4 ----
    const unlockOld = await svc.unlockBay({ bayId: 'n1', receiptId: 'old-A', terminal: 'left' });
    assert.equal(unlockOld.acks[0].acked, true);
    assert.equal(unlockOld.acks[0].boot, 4);

    // ---- 9. t=26 门传感器：lockBoot=4 与锁确认代次一致（门本身只作佐证）----
    await advance(controller, 26);
    await wait((e) => e.lockEvents.some((x) => x.bay === 'n1' && x.at === 26), 't=26 n1 门事件');
    await wait((e) => e.lockEvents.find((x) => x.at === 26)?.bootConsistent === true, '门事件锁代次核对一致');

    // ---- 10. t=30 e1 独立托盘读到 spanner-7（与 moveMs=7 吻合），源未清空仍不放行 ----
    await advance(controller, 30);
    await wait((e) => e.transfers.get(trId).gates.physicalMoved === true, 't=30 e1 托盘证实实物迁入');
    assert.equal(eng.transfers.get(trId).status, 'in-progress');
    assert.throws(
      () => eng.assertBayReassignable('n1', { receiptId: 'loan-new-L' }),
      (err) => err.code === 'BAY_NOT_REASSIGNABLE',
    );

    // ---- 11. t=31 n1 空盘：源清空 → 迁移完成，old-A 的 n1 授权释放 ----
    await inject(controller, 'latch', 'tray', { bay: 'n1', weight: 0, tags: [], at: 31 });
    await wait((e) => e.transfers.get(trId).status === 'completed', '换格全部闸门齐、迁移完成');
    const doneTransfer = eng.transfers.get(trId);
    assert.deepEqual(
      Object.values(doneTransfer.gates),
      [true, true, true, true, true, true, true, true],
    );
    assert.doesNotThrow(() => eng.assertBayReassignable('n1', { receiptId: 'loan-new-L' }));
    const oldAuth = [...eng.authorizations.values()].find((a) => a.receiptId === 'old-A' && a.bay === 'n1');
    assert.equal(oldAuth.state, 'released');

    // ---- 12. 新长件实物入 n1（t=34，晚于 prior.heldThrough=33）----
    await inject(controller, 'latch', 'tray', { bay: 'n1', weight: 12.4, tags: ['new-L'], at: 34 });
    await wait((e) => e.bays.get('n1')?.physical?.tags?.includes('new-L'), 'new-L 入 n1 托盘证据');

    // ---- 13. 下一组更大替换件借同一纸屏得到明确指示（paper 表面，不刷新冷旧屏）----
    const paper = await svc.direct({
      receiptId: 'loan-new-L', bayId: 'n1', surface: 'paper', coverId, terminal: 'right-shift',
    });
    const paperPage = paper.instruction.pageId;
    await inject(controller, 'old-screen', 'display', {
      screen: 'old7', zone: 'full', generation: 6, current: paperPage, optical: true, cover: 1, at: 35,
    });
    await wait((e) => e.instructions.find((i) => i.id === paper.instruction.id)?.status === 'confirmed', '纸屏新指示光学确认');
    assert.equal(eng.authorizations.get(paper.authorization.id).state, 'active');
    assert.equal(eng.authorizations.get(paper.authorization.id).opticalConfirmed, true);

    // 同一纸屏可见位置不得再授权给第二位领用者（先登记第二位的件与回执）。
    svc.registerIntake({ assetId: 'someone-else-tool', receiptId: 'someone-else' });
    await assert.rejects(
      () => svc.direct({ receiptId: 'someone-else', bayId: 'n1', surface: 'paper', coverId }),
      (err) => err.code === 'DOUBLE_AUTHORIZATION',
    );

    // ---- 14. 同一次新取件：意图评估（在件/文字/身份/唯一槽位通过，尚缺新鲜移出）----
    const intent = svc.startPickup({ receiptId: 'loan-new-L', terminal: 'right-shift' });
    assert.equal(intent.session.bay, 'n1');
    const check = Object.fromEntries(intent.decision.checks.map((c) => [c.name, c.ok]));
    assert.equal(check['direction-confirmed-on-screen'], true);
    assert.equal(check['text-currently-readable'], true);
    assert.equal(check['terminal-identity'], true);
    assert.equal(check['terminal-matches-direction'], true);
    assert.equal(check['single-authorization-per-visible-slot'], true);
    assert.equal(check['physical-present-before-open'], true);
    assert.equal(check['door-access-corroborated'], false); // 门还没发生
    assert.equal(check['fresh-removal-proof'], false);

    // 开锁 → t=36 门（代次一致）→ t=37 新鲜空盘移出证据 → 完成
    const unlockNew = await svc.unlockBay({ bayId: 'n1', receiptId: 'loan-new-L', terminal: 'right-shift' });
    assert.equal(unlockNew.acks[0].acked, true);
    await inject(controller, 'latch', 'door', { bay: 'n1', lockBoot: 4, unlatched: true, at: 36 });
    await wait((e) => e.lockEvents.find((x) => x.at === 36)?.bootConsistent === true, 'new-L 开门锁代次一致');
    await inject(controller, 'latch', 'tray', { bay: 'n1', weight: 0, tags: [], at: 37 });
    // 设备观测走独立通道异步到达：等本次会话的全部阻断闸门齐备再完成。
    await wait((e) => {
      const s = e.sessions.get(intent.session.id);
      return s ? e.evaluatePickup(s).allowed : false;
    }, 'new-L 领取闸门齐备（含新鲜移出证据）');

    const completed = await svc.completePickup({ sessionId: intent.session.id });
    const rec = completed.record;
    assert.equal(rec.status, 'completed');
    assert.equal(rec.assetId, 'new-L');
    assert.equal(rec.effectiveBayAtDecision, 'n1');
    assert.equal(rec.terminal, 'right-shift');
    assert.equal(rec.direction.screenId, 'old7');
    assert.equal(rec.direction.surface, 'paper');
    assert.equal(rec.direction.pageId, paperPage);
    assert.equal(rec.evidence.present.source, 'tray');
    assert.equal(rec.evidence.removal.source, 'tray-absence');
    assert.equal(rec.evidence.door.bootConsistent, true);
    assert.equal(eng.receipts.get('loan-new-L').status, 'picked-up');

    // ---- 15. 回看：old-A 的“领取当时”永远是 old7/seat17/n1；换格只追加 ----
    const histOld = svc.pickupHistory('old-A');
    assert.equal(histOld.selected.direction.screenId, 'old7');
    assert.equal(histOld.selected.direction.pageId, 'seat17');
    assert.equal(histOld.selected.bay, 'n1');
    assert.equal(histOld.moves.length, 1);
    assert.equal(histOld.moves[0].fromBay, 'n1');
    assert.equal(histOld.moves[0].toBay, 'e1');
    assert.equal(histOld.moves[0].status, 'completed');
    assert.equal(histOld.moves[0].terminalConfirmedAt, 23);
    assert.ok(histOld.directions.some((i) => i.bay === 'e1' && i.status === 'confirmed'));
    // 历史种子页的确认时间仍为 t=1，未被 t=17 失败回读或任何新图改写。
    const seed = eng.instructions.find((i) => i.id === 'seed-old-A-seat17');
    assert.equal(seed.opticalConfirmedAt, 1);
    assert.equal(seed.status, 'confirmed');

    const histNew = svc.pickupHistory('loan-new-L');
    assert.equal(histNew.completed.direction.surface, 'paper');
    assert.equal(histNew.completed.direction.screenId, 'old7');
    assert.equal(histNew.completed.effectiveBayAtDecision, 'n1');

    // ---- 16. 台架 requests 交叉核对：图更新、锁、终端通知都真实发出 ----
    const reqs = await controller.requests();
    const cmds = reqs.requests;
    const displayCmds = cmds.filter((r) => r.command?.op === 'display');
    const e1Cmd = displayCmds.find((r) => r.device === 'new-screen' && r.command.zone === 'e1');
    assert.ok(e1Cmd, '新屏收到 e1 分区图命令');
    assert.equal(e1Cmd.command.receipt, 'old-A');
    assert.equal(displayCmds.filter((r) => r.device === 'old-screen').length, 0, '纸屏路径不向冷旧屏发整页刷新');
    const n1Unlocks = cmds.filter((r) => r.command?.op === 'unlock' && r.command.bay === 'n1');
    assert.equal(n1Unlocks.length, 2);
    assert.ok(cmds.some((r) => r.command?.op === 'terminal-notify' && r.command.terminal === 'left' && r.command.toBay === 'e1'));

    // ---- 17. 对账：中心若仍持 t=5 旧声称，应被判为 stale 而非当前事实 ----
    const report = svc.reconcile({
      pickups: [{ receipt: 'old-A', asset: 'spanner-7', bay: 'n1', screen: 'old7', actual: false, kind: 'old-scan', at: 5 }],
    });
    const item = report.items.find((i) => i.receiptId === 'old-A');
    assert.equal(item.status, 'stale');
    assert.ok(item.reasons.join(' ').includes('旧事实'));
  } finally {
    await stack.cleanup();
  }
});
