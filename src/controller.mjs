// 台架控制端（tools/bench.mjs 的 controller，line JSON）客户端。
// 控制协议每条命令对应一条回复；这里用串行调用 + 队列读取，避免把设备 id 字段误当请求 id。

import net from 'node:net';
import { once } from 'node:events';
import { encode, createDecoder } from './wire.mjs';

export class BenchController {
  constructor(port, host = '127.0.0.1', { timeoutMs = 3000 } = {}) {
    this.port = port;
    this.host = host;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.queue = [];
    this.waiters = [];
    this.seq = 0;
  }

  async connect() {
    this.socket = net.createConnection({ port: this.port, host: this.host });
    const decoder = createDecoder('line', (msg) => this._push(msg));
    this.socket.on('data', decoder);
    this.socket.on('error', () => {});
    await once(this.socket, 'connect');
    return this;
  }

  _push(message) {
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      this.queue.push(message);
    }
  }

  read() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.timer === timer);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error('控制端回复超时'));
      }, this.timeoutMs);
      timer.unref?.();
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async call(message) {
    this.socket.write(encode(message, 'line'));
    return this.read();
  }

  advance(to) { return this.call({ op: 'advance', to }); }
  inject(id, kind, body) { return this.call({ op: 'inject', id, kind, body }); }
  isolate(id) { return this.call({ op: 'isolate', id }); }
  connectDevice(id) { return this.call({ op: 'connect', id }); }
  restart(id) { return this.call({ op: 'restart', id }); }
  dropReply(id) { return this.call({ op: 'drop-reply', id }); }
  requests() { return this.call({ op: 'requests' }); }

  close() {
    try { this.socket?.destroy(); } catch { /* ignore */ }
  }
}
