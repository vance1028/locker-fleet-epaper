import { readFile } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start as startBench } from '../tools/bench.mjs';
import { HandoverService } from '../src/service.mjs';
import { BenchController } from '../src/controller.mjs';

export async function loadFixture(name = 'station.json') {
  return JSON.parse(await readFile(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));
}

// 起一套真实台架 + 交接服务（设备走真实 TCP/UDP 回环）。
export async function startStack({ dataFile = false, ackTimeoutMs = 700 } = {}) {
  const station = await loadFixture();
  const bench = await startBench(station);
  const controller = await new BenchController(bench.addresses.controller).connect();
  let file = null;
  if (dataFile) {
    const dir = mkdtempSync(join(tmpdir(), 'handover-test-'));
    file = join(dir, 'state.json');
  }
  const svc = new HandoverService({ station, addresses: bench.addresses, dataFile: file, ackTimeoutMs });
  await svc.start();
  // 给 UDP listen / 首轮 history 一点落地时间。
  await new Promise((r) => setTimeout(r, 60));
  return {
    station, bench, controller, svc,
    tmpFile: file,
    async cleanup() {
      try { await svc.stop(); } catch { /* ignore */ }
      try { controller.close(); } catch { /* ignore */ }
      try { await bench.close(); } catch { /* ignore */ }
    },
  };
}

export async function advance(controller, to) {
  return controller.advance(to);
}

export async function inject(controller, id, kind, body) {
  return controller.inject(id, kind, body);
}

// 把 fixture 的一条事件以“设备推送信封”的形式喂给引擎（纯领域测试用）。
export function replayEvent(engine, fixture, index) {
  const [time, deviceId, kind, body] = fixture.events[index];
  const boot = fixture.devices.find(([id]) => id === deviceId)?.[2] ?? 0;
  return engine.ingestObservation({
    device: deviceId, boot, position: index + 1, kind, body, at: time,
  });
}
