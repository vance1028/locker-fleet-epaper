// 设备舰队客户端：按 fixture.devices 给出的 mode/port 连接全部替身（生产中换成真实设备地址即可）。
//
// 协议纪律（docs/device.md）：
//  - 每条请求带 id；设备回报的 type:'received' 只确认“收到请求”；
//  - 实际观测只通过独立推送 / history 事件到达，二者按 device+boot+position 幂等去重；
//  - history 带 boot/after：设备重启后 boot 增加、日志清空并报告 gap，客户端必须换代次重新同步；
//  - UDP 设备先 op:'listen' 订阅推送，也可以直接用 history 主动拉取。

import net from 'node:net';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { encode, createDecoder } from './wire.mjs';

export class DeviceFleet extends EventEmitter {
  constructor({ devices, host = '127.0.0.1', ackTimeoutMs = 1500, resyncIntervalMs = 1000, logger = console }) {
    super();
    this.host = host;
    this.ackTimeoutMs = ackTimeoutMs;
    this.resyncIntervalMs = resyncIntervalMs;
    this.logger = logger;
    // devices: [{ id, mode, port, boot }]
    this.specs = new Map(devices.map((d) => [d.id, d]));
    this.links = new Map();
    this.acks = new Map(); // requestId -> { resolve, timer }
    this.seq = 0;
    this.timer = null;
    this.closed = false;
  }

  async start() {
    await Promise.all([...this.specs.values()].map((spec) => this._startLink(spec)));
    this.timer = setInterval(() => {
      if (this.closed) return;
      for (const spec of this.specs.values()) {
        const link = this.links.get(spec.id);
        if (spec.mode === 'udp' || (link && !link.online)) this.historySync(spec.id).catch(() => {});
      }
    }, this.resyncIntervalMs);
    this.timer.unref?.();
  }

  _startLink(spec) {
    if (spec.mode === 'udp') return this._startUdp(spec);
    return this._startTcp(spec);
  }

  _startTcp(spec) {
    const link = { spec, mode: spec.mode, sock: null, online: false, boot: spec.boot ?? null, position: 0, retries: 0, reconnectTimer: null };
    this.links.set(spec.id, link);
    this._connectTcp(link);
  }

  _connectTcp(link) {
    const { spec } = link;
    const sock = net.createConnection({ host: this.host, port: spec.port });
    link.sock = sock;
    const decoder = createDecoder(spec.mode, (msg) => {
      try { this._onMessage(link, msg); } catch (err) { this.logger?.warn?.('[fleet] 消息处理失败', err?.message); }
    });
    sock.on('data', decoder);
    sock.on('connect', () => {
      link.online = true;
      link.retries = 0;
      this.emit('link', { device: spec.id, online: true });
      this._sendRaw(link, { id: `hello-${spec.id}`, op: 'hello' });
      this.historySync(spec.id).catch(() => {});
    });
    sock.on('close', () => {
      link.online = false;
      this.emit('link', { device: spec.id, online: false });
      if (this.closed) return;
      link.retries += 1;
      const delay = Math.min(1000, 80 * 2 ** Math.min(link.retries, 5));
      link.reconnectTimer = setTimeout(() => { if (!this.closed) this._connectTcp(link); }, delay);
      link.reconnectTimer.unref?.();
    });
    sock.on('error', () => { /* close 事件负责重连 */ });
  }

  _startUdp(spec) {
    const socket = dgram.createSocket('udp4');
    const link = { spec, mode: 'udp', sock: socket, online: true, boot: spec.boot ?? null, position: 0 };
    this.links.set(spec.id, link);
    socket.on('message', (buffer) => {
      try { this._onMessage(link, JSON.parse(buffer.toString('utf8'))); } catch { /* 忽略非法数据报 */ }
    });
    socket.on('error', () => {});
    return new Promise((resolve) => {
      socket.bind(0, this.host, () => {
        this._sendRaw(link, { id: `listen-${spec.id}`, op: 'listen' });
        this.historySync(spec.id).catch(() => {});
        resolve();
      });
    });
  }

  _sendRaw(link, message) {
    const payload = encode(message, link.mode);
    if (link.mode === 'udp') {
      link.sock.send(payload, link.spec.port, this.host);
    } else if (link.sock && !link.sock.destroyed) {
      link.sock.write(payload);
    } else {
      throw new Error(`设备 ${link.spec.id} 连接不可用`);
    }
  }

  // 发送一条带 id 的业务命令；等待 received 确认（只代表接收），超时不代表失败——
  // 重连/history 会补回确认，调用方可监听 'ack'。
  command(deviceId, message, { timeoutMs = this.ackTimeoutMs } = {}) {
    const link = this.links.get(deviceId);
    if (!link) return Promise.reject(new Error(`未知设备 ${deviceId}`));
    if (!message.id) message.id = `cmd-${++this.seq}`;
    const requestId = message.id;
    return new Promise((resolve) => {
      const entry = {
        resolve: (result) => { clearTimeout(timer); this.acks.delete(requestId); resolve(result); },
        timer: null,
      };
      const timer = setTimeout(() => {
        if (this.acks.get(requestId) === entry) this.acks.delete(requestId);
        resolve({ acked: false, reason: 'ack-timeout' });
      }, timeoutMs);
      timer.unref?.();
      entry.timer = timer;
      this.acks.set(requestId, entry);
      try {
        this._sendRaw(link, message);
      } catch (err) {
        clearTimeout(timer);
        this.acks.delete(requestId);
        resolve({ acked: false, reason: 'offline', error: err.message });
      }
    });
  }

  _handleAckRecord(rec) {
    if (!rec?.id) return;
    const entry = this.acks.get(rec.id);
    if (entry) entry.resolve({ acked: true, boot: rec.boot ?? null, at: rec.at ?? null });
    this.emit('ack', { id: rec.id, device: rec.device ?? null, boot: rec.boot ?? null, at: rec.at ?? null });
  }

  _onMessage(link, msg) {
    if (msg.type === 'hello') {
      if (msg.boot != null && msg.boot !== link.boot) this._generationChanged(link, msg.boot);
      else if (msg.boot != null) link.boot = msg.boot;
      this.emit('hello', { device: link.spec.id, boot: msg.boot ?? link.boot });
      return;
    }
    if (msg.type === 'received') {
      if (msg.boot != null) link.boot = msg.boot;
      this._handleAckRecord(msg);
      return;
    }
    if (msg.type === 'history') {
      if (msg.boot != null && msg.boot !== link.boot) this._generationChanged(link, msg.boot);
      else if (msg.boot != null) link.boot = msg.boot;
      if (msg.gap) this.emit('gap', { device: link.spec.id, boot: msg.boot ?? link.boot, after: link.position });
      for (const ackRec of msg.received ?? []) this._handleAckRecord(ackRec);
      for (const env of msg.events ?? []) this._ingestEnvelope(link, env);
      return;
    }
    // 独立观测推送：{ at, device, boot, position, kind, body }
    if (msg.kind && msg.body && msg.position != null) {
      this._ingestEnvelope(link, msg);
      return;
    }
    this.emit('message', { device: link.spec.id, message: msg });
  }

  _generationChanged(link, newBoot) {
    const oldBoot = link.boot;
    link.boot = newBoot;
    link.position = 0; // 新代次日志清空、位置重新计数
    this.emit('generation', { device: link.spec.id, oldBoot, newBoot });
    this.logger?.info?.(`[fleet] 设备 ${link.spec.id} 代次变化 boot ${oldBoot} -> ${newBoot}，重新同步`);
  }

  _ingestEnvelope(link, env) {
    if (env.boot != null) {
      if (env.boot !== link.boot && link.boot != null) this._generationChanged(link, env.boot);
      else link.boot = env.boot;
    }
    if (Number.isInteger(env.position)) link.position = Math.max(link.position ?? 0, env.position);
    this.emit('observation', {
      device: env.device ?? link.spec.id,
      boot: env.boot ?? link.boot,
      position: env.position ?? null,
      kind: env.kind,
      body: env.body ?? {},
      at: env.at ?? null,
      receivedAt: Date.now(),
    });
  }

  async historySync(deviceId) {
    const link = this.links.get(deviceId);
    if (!link) return;
    const message = { id: `hist-${deviceId}-${++this.seq}`, op: 'history', boot: link.boot ?? this.specs.get(deviceId)?.boot ?? 0, after: link.position ?? 0 };
    try {
      this._sendRaw(link, message);
    } catch {
      // 连接不可用时等重连/周期扫描。
    }
  }

  async resyncAll() {
    await Promise.all([...this.specs.keys()].map((id) => this.historySync(id).catch(() => {})));
  }

  status() {
    const out = {};
    for (const [id, l] of this.links.entries()) {
      out[id] = { id, mode: l.mode, port: l.spec.port, online: l.online, boot: l.boot, position: l.position };
    }
    return out;
  }

  async close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const link of this.links.values()) {
      if (link.reconnectTimer) clearTimeout(link.reconnectTimer);
      try {
        if (link.mode === 'udp') await new Promise((r) => link.sock.close(r));
        else link.sock?.destroy();
      } catch { /* ignore */ }
    }
    for (const entry of this.acks.values()) clearTimeout(entry.timer);
    this.acks.clear();
  }
}
