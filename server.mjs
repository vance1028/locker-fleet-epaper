#!/usr/bin/env node
// 本地交接服务启动入口（npm start）。
//
// 用法：
//   npm start                         # 内置台架（fixtures/station.json）+ 柜台 API（默认 8787）
//   PORT=9000 npm start
//   BENCH_ADDRESSES='<npm run bench 输出的 JSON>' npm start   # 挂到已运行的台架
//   BENCH_ADDRESSES_FILE=/tmp/addr.json npm start
//   STATION_FIXTURE=/path/to/station.json DATA_FILE=/tmp/ledger.json npm start
//
// 启动后输出 API/控制台地址与台架地址；Ctrl+C 结束。

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { startLocalHandover } from './src/boot.mjs';

const root = new URL('./', import.meta.url);
const fixturePath = process.env.STATION_FIXTURE
  ? pathToFileURL(process.env.STATION_FIXTURE).href
  : new URL('fixtures/station.json', root);

let addresses;
if (process.env.BENCH_ADDRESSES) {
  addresses = JSON.parse(process.env.BENCH_ADDRESSES);
} else if (process.env.BENCH_ADDRESSES_FILE) {
  addresses = JSON.parse(await readFile(process.env.BENCH_ADDRESSES_FILE, 'utf8'));
}

const dataFile = process.env.DATA_FILE ?? new URL('data/handover-state.json', root).pathname;

const stack = await startLocalHandover({
  fixturePath,
  addresses,
  dataFile,
  port: Number(process.env.PORT ?? 8787),
});

process.stdout.write(JSON.stringify({
  service: 'shared-tool-locker-handover',
  api: stack.apiUrl,
  console: `${stack.apiUrl}/`,
  clock: '由台架 advance 驱动；柜台页与 /api/bench/control 可注入 advance/inject/isolate/restart',
  bench: stack.addresses,
  dataFile,
}, null, 2) + '\n');

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await stack.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
