// 现场设备报文编解码。
// 与 docs/device.md 公布的三种模式一致：
//   line   : UTF-8 JSON 行，以 \n 分界（TCP 分块不等于消息边界）
//   binary : 大端两字节长度前缀 + UTF-8 JSON
//   udp    : 单个数据报就是一条 UTF-8 JSON
// 单条有效负载最长 16384 字节。

export const LIMIT = 16384;

export function encode(message, mode) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > LIMIT) throw new RangeError('设备报文超长');
  if (mode === 'udp') return body;
  if (mode === 'line') return Buffer.concat([body, Buffer.from('\n', 'utf8')]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length);
  return Buffer.concat([length, body]);
}

// 返回一个可复用的解码器：每收到一个 TCP 数据块调用一次 decoder(block)，
// 解出的每条完整消息交给 handle。
export function createDecoder(mode, handle) {
  if (mode === 'udp') {
    return (packet) => handle(JSON.parse(packet.toString('utf8')));
  }
  let pending = Buffer.alloc(0);
  return (block) => {
    pending = Buffer.concat([pending, block]);
    for (;;) {
      const offset = mode === 'binary' ? 2 : 0;
      if (pending.length < offset) return;
      const length = mode === 'binary' ? pending.readUInt16BE(0) : null;
      const end = mode === 'binary' ? offset + length : pending.indexOf(10);
      if (mode === 'binary') {
        if (length > LIMIT) throw new RangeError('设备报文超长');
        if (pending.length < end) return;
      } else if (end < 0) {
        if (pending.length > LIMIT) throw new RangeError('设备报文超长');
        return;
      }
      const next = end + (mode === 'binary' ? 0 : 1);
      const raw = pending.subarray(offset, end);
      pending = pending.subarray(next);
      if (raw.length) handle(JSON.parse(raw.toString('utf8')));
    }
  };
}
