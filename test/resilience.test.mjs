import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, inject } from './helpers.mjs';

test('丢确认经 history 补回、设备重启换代次重连、UDP 断接期观测恢复后补录', async () => {
  const stack = await startStack({ ackTimeoutMs: 300 });
  const { svc, controller } = stack;
  const eng = svc.engine;
  const wait = (pred, label, ms = 6000) => svc.waitFor(pred, { label, timeoutMs: ms });
  try {
    await new Promise((r) => setTimeout(r, 80));

    // --- 1) new-screen 丢失下一条 received 并断开：命令经重连 + history 的 received 补回关联 ---
    svc.registerIntake({ assetId: 'res-item', receiptId: 'res-r' });
    await controller.dropReply('new-screen');
    const d = await svc.direct({ receiptId: 'res-r', bayId: 'e2' });
    await wait(
      (e) => e.commandLog.some((c) => c.message.id === d.instruction.id && c.status === 'received'),
      '丢确认后由 history 补回 received',
    );
    assert.ok(svc.ackLog.some((a) => a.id === d.instruction.id));

    // --- 2) new-screen 重启（boot 8 -> 9）：舰队检测代次并重新同步，之后推送可达 ---
    const restartReply = await controller.restart('new-screen');
    assert.equal(restartReply.boot, 9);
    await wait(() => svc.fleet.links.get('new-screen')?.boot === 9, 'new-screen 新代次');
    await inject(controller, 'new-screen', 'display', {
      screen: 'new8', zone: 'e2', generation: 9, current: 'after-restart-page', optical: true, at: 50,
    });
    await wait(
      (e) => e.observations.some((o) => o.kind === 'display' && o.body?.current === 'after-restart-page'),
      '重启后推送的观测可达',
    );

    // --- 3) UDP latch 被 isolate 期间注入的托盘观测，connect 后经 history 补录 ---
    await controller.isolate('latch');
    await inject(controller, 'latch', 'tray', { bay: 'n2', weight: 3.3, tags: ['resilient-asset'], at: 60 });
    await new Promise((r) => setTimeout(r, 250));
    await controller.connectDevice('latch');
    await svc.fleet.historySync('latch');
    await wait(
      (e) => e.bays.get('n2')?.physical?.tags?.includes('resilient-asset'),
      'UDP 隔离期观测经 history 补录',
    );

    // --- 4) 所有设备最终在线（UDP 无连接概念，以可收发为准）---
    const status = svc.devices();
    assert.equal(status['old-screen'].online, true);
    assert.equal(status['new-screen'].online, true);
    assert.equal(status['console'].online, true);
  } finally {
    await stack.cleanup();
  }
});
