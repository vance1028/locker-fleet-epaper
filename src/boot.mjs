// 一键装配：台架（或外部地址）+ 设备舰队 + 交接服务 + 柜台 HTTP API + 台架控制代理。
// server.mjs（npm start）与任何程序化调用方都使用这个工厂。

import { readFile } from 'node:fs/promises';
import { start as startBench } from '../tools/bench.mjs';
import { HandoverService } from './service.mjs';
import { createApiServer } from './http.mjs';
import { BenchController } from './controller.mjs';

export async function startLocalHandover(options = {}) {
  const {
    fixturePath = new URL('../fixtures/station.json', import.meta.url),
    station: stationOption = null,
    addresses = null,        // 外部已运行台架的 addresses；缺省则在进程内启动台架
    bench: benchOption = null,
    port = Number(process.env.PORT ?? 8787),
    host = '127.0.0.1',
    dataFile = null,
    logger = console,
    ackTimeoutMs = 1200,
  } = options;

  const station = stationOption ?? JSON.parse(await readFile(fixturePath, 'utf8'));
  let bench = benchOption;
  let addrs = addresses;
  let controller = null;

  if (!addrs) {
    bench = bench ?? await startBench(station);
    addrs = bench.addresses;
    controller = await new BenchController(addrs.controller, host).connect();
  }

  const service = new HandoverService({ station, addresses: addrs, host, dataFile, logger, ackTimeoutMs });
  await service.start();
  const api = await createApiServer(service, { port, host, controller });

  return {
    station, bench, addresses: addrs, controller, service, api,
    apiUrl: `http://${host}:${api.port}`,
    async close() {
      await api.close().catch(() => {});
      await service.stop().catch(() => {});
      controller?.close();
      await bench?.close().catch(() => {});
    },
  };
}
