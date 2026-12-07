#!/usr/bin/env node
// 与 tools/bench.mjs 对应的服务入口别名：node tools/service.mjs
// 实际装配与参数见 ../server.mjs（npm start 等价于 node server.mjs）。
await import('../server.mjs');
