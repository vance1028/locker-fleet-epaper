// 共享维修间本地交接服务 · 库入口。
// 程序化使用示例：
//   import { startLocalHandover } from './index.mjs';
//   const stack = await startLocalHandover({ port: 0 });
//   await stack.service.registerIntake({ assetId: 't1', receiptId: 'r1' });
//   ...
//   await stack.close();

export { startLocalHandover } from './src/boot.mjs';
export { HandoverService, LocalCenter, DomainError } from './src/service.mjs';
export { HandoverEngine, locationSlot } from './src/domain.mjs';
export { DeviceFleet } from './src/devices.mjs';
export { createApiServer } from './src/http.mjs';
export { BenchController } from './src/controller.mjs';
export { JsonStore } from './src/store.mjs';
export { encode, createDecoder, LIMIT } from './src/wire.mjs';
