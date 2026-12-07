import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack } from './helpers.mjs';
import { createApiServer } from '../src/http.mjs';

test('HTTP 柜台 API：健康、控制台页面、寄存/方案/历史/错误映射', async () => {
  const stack = await startStack();
  let api;
  try {
    // 推进合成时间线前两步，让 old-A 的历史选择快照存在。
    await stack.controller.advance(5);
    await stack.svc.waitFor((e) => e.selections.has('old-A'), 'old-A 历史选择落账');
    api = await createApiServer(stack.svc, { port: 0 });
    const base = `http://127.0.0.1:${api.port}`;

    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const html = await fetch(`${base}/`).then((r) => r.text());
    assert.match(html, /共享维修间/);
    assert.match(html, /api\/pickups/);

    const intakeRes = await fetch(`${base}/api/intake`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: 'http-item', size: 'tool', weight: 0.5, receiptId: 'http-r1' }),
    });
    assert.equal(intakeRes.status, 201);
    const intake = await intakeRes.json();
    assert.equal(intake.asset.id, 'http-item');

    const state = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.ok(state.assets.some((a) => a.id === 'http-item'));
    assert.ok(state.bays.some((b) => b.id === 'n1' && b.long === true));
    assert.ok(state.screens.some((s) => s.id === 'old7' && s.capability === 'full'));

    const plan = await fetch(`${base}/api/plan?assetId=http-item`).then((r) => r.json());
    assert.ok(plan.options.length >= 4);
    assert.ok(plan.options.every((o) => typeof o.bayId === 'string'));

    const history = await fetch(`${base}/api/pickups/old-A`).then((r) => r.json());
    assert.equal(history.receiptId, 'old-A');
    assert.equal(history.selected.direction.pageId, 'seat17');

    const devices = await fetch(`${base}/api/devices`).then((r) => r.json());
    assert.ok(devices['old-screen'] && devices['new-screen'] && devices.latch);

    // 参数错误 → 400 结构化错误。
    const bad = await fetch(`${base}/api/intake`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.equal(badBody.error.code, 'BAD_REQUEST');

    // 未知路由 → 404。
    const nf = await fetch(`${base}/api/does-not-exist`);
    assert.equal(nf.status, 404);

    // 业务冲突 → 409：old-A 的历史授权仍占着 old7/full/n1 槽位，
    // 给新回执在同一老屏槽位下指示会被拒绝（先登记回执）。
    await fetch(`${base}/api/intake`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetId: 'dup-item', receiptId: 'dup-r' }),
    });
    const conflict = await fetch(`${base}/api/directions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ receiptId: 'dup-r', bayId: 'n1', terminal: 'x' }),
    });
    assert.equal(conflict.status, 409);
    const conflictBody = await conflict.json();
    assert.equal(conflictBody.error.code, 'DOUBLE_AUTHORIZATION');
  } finally {
    if (api) await api.close();
    await stack.cleanup();
  }
});
