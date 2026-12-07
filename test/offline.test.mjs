import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, inject } from './helpers.mjs';

test('晚班中心不可达时仅凭本地设备完成新领取，中心恢复后对账识别旧事实与冲突', async () => {
  const stack = await startStack();
  const { svc, controller } = stack;
  const eng = svc.engine;
  const wait = (pred, label, ms = 5000) => svc.waitFor(pred, { label, timeoutMs: ms });
  try {
    await new Promise((r) => setTimeout(r, 80)); // 首轮 UDP listen/history 落地
    svc.setCenterOnline(false); // 中心不可达 → 进入本地晚班模式
    assert.equal(svc.center.records.length, 0);

    // 晚班柜台登记一件新工具，全程不依赖中心。
    svc.registerIntake({ assetId: 'torch-9', size: 'tool', weight: 0.8, receiptId: 'night-torch' });
    await inject(controller, 'latch', 'tray', { bay: 'e2', weight: 0.8, tags: ['torch-9'], at: 100 });
    await wait((e) => e.bays.get('e2')?.physical?.tags?.includes('torch-9'), 'e2 在件托盘');

    const d = await svc.direct({ receiptId: 'night-torch', bayId: 'e2', terminal: 'night-left' });
    await inject(controller, 'new-screen', 'display', {
      screen: 'new8', zone: 'e2', generation: 8, current: d.instruction.pageId, optical: true, at: 101,
    });
    await wait((e) => e.instructions.find((i) => i.id === d.instruction.id)?.status === 'confirmed', 'e2 光学确认');

    const intent = svc.startPickup({ receiptId: 'night-torch', terminal: 'night-left' });
    assert.equal(intent.decision.allowed, false); // 尚缺新鲜移出
    await svc.unlockBay({ bayId: 'e2', receiptId: 'night-torch', terminal: 'night-left' });
    await inject(controller, 'latch', 'door', { bay: 'e2', lockBoot: 4, unlatched: true, at: 102 });
    await inject(controller, 'latch', 'tray', { bay: 'e2', weight: 0, tags: [], at: 103 });
    await wait((e) => {
      const s = e.sessions.get(intent.session.id);
      return s && e.evaluatePickup(s).allowed;
    }, '夜班领取闸门齐备');

    const done = await svc.completePickup({ sessionId: intent.session.id });
    assert.equal(done.record.status, 'completed');
    assert.equal(done.record.direction.screenId, 'new8');
    assert.equal(done.record.effectiveBayAtDecision, 'e2');
    assert.ok(eng.outbox.some((o) => o.kind === 'pickup-completed' && o.receiptId === 'night-torch'));
    assert.equal(svc.center.records.length, 0, '离线期间不推送中心');

    // 中心恢复：setCenterOnline(true) 自动补推本地台账。
    const flushed = svc.setCenterOnline(true);
    assert.ok(flushed.pendingOutbox >= 0);
    assert.equal(svc.center.records.length, 1);

    // 中心回来后带回它的旧视图：old-A 的 t=5 未证实扫码（旧事实）、一个幽灵“已领取”。
    const report = svc.reconcile({
      pickups: [
        { receipt: 'old-A', asset: 'spanner-7', bay: 'n1', screen: 'old7', actual: false, kind: 'old-scan', at: 5 },
        { receipt: 'night-torch', asset: 'torch-9', bay: 'e2', screen: 'new8', completed: true, at: 103 },
        { receipt: 'phantom-night', asset: 'ghost', bay: 'n2', completed: true, at: 120 },
      ],
    });
    const oldA = report.items.find((i) => i.receiptId === 'old-A');
    assert.equal(oldA.status, 'stale');
    assert.ok(oldA.reasons.join(' ').includes('旧事实'));
    const night = report.items.find((i) => i.receiptId === 'night-torch');
    assert.equal(night.status, 'match');
    const phantom = report.items.find((i) => i.receiptId === 'phantom-night');
    assert.equal(phantom.status, 'conflict');
    assert.ok(report.crossChecks);
  } finally {
    await stack.cleanup();
  }
});
