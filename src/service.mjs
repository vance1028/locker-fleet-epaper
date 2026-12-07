// HandoverService：把领域引擎与现场设备舰队、本地台账、中心同步装配起来，
// 对外提供柜台操作与“等待观测条件”的编排能力。HTTP 层和测试都只依赖这里的方法。

import { EventEmitter } from 'node:events';
import { HandoverEngine, DomainError } from './domain.mjs';
import { DeviceFleet } from './devices.mjs';
import { JsonStore } from './store.mjs';

// 本地中心替身：中心不可达时记录只进 outbox；恢复后可推送并对账。
export class LocalCenter {
  constructor() {
    this.online = true;
    this.records = [];
    this.receivedAt = [];
  }
  push(bundle) {
    if (!this.online) throw new Error('center unreachable');
    this.records.push(bundle);
    this.receivedAt.push(Date.now());
    return { ok: true, received: this.records.length };
  }
  snapshot() {
    const pickups = [];
    for (const bundle of this.records) {
      for (const p of bundle.completions ?? []) {
        pickups.push({ receipt: p.receiptId, asset: p.assetId, bay: p.effectiveBayAtDecision, screen: p.direction?.screenId, completed: true, at: p.completedAt });
      }
      for (const s of bundle.selections ?? []) {
        pickups.push({ receipt: s.receiptId, asset: s.assetId, bay: s.bay, screen: s.direction?.screenId ?? null, actual: s.actual, at: s.reportedAt, kind: 'old-scan' });
      }
    }
    return { pickups };
  }
}

export class HandoverService extends EventEmitter {
  constructor(options = {}) {
    super();
    const {
      station,
      addresses = null,          // bench.addresses：{ controller, devices: { id: {port, mode} } }
      host = '127.0.0.1',
      dataFile = null,
      fleet = null,               // 允许测试注入自建舰队
      ackTimeoutMs = 1200,
      logger = console,
      center = null,
    } = options;
    if (!station) throw new Error('HandoverService 需要 station(fixture)');
    this.station = station;
    this.addresses = addresses;
    this.host = host;
    this.logger = logger;
    this.engine = new HandoverEngine(station);
    this.store = dataFile ? new JsonStore(dataFile) : null;
    if (this.store) {
      const snap = this.store.load();
      if (snap) this.engine.loadSnapshot(snap);
    }
    this.center = center ?? new LocalCenter();
    this.center.online = this.engine.centerOnline;

    this.fleet = fleet ?? (addresses
      ? new DeviceFleet({
        host,
        ackTimeoutMs,
        logger,
        devices: (station.devices ?? []).map(([id, mode, boot]) => ({
          id, mode, boot,
          port: addresses.devices?.[id]?.port ?? addresses[id]?.port,
        })),
      })
      : null);

    if (this.fleet) {
      this.fleet.on('observation', (env) => this._handleObservation(env));
      this.fleet.on('ack', (rec) => {
        this.ackLog.push(rec);
        if (this.ackLog.length > 500) this.ackLog.shift();
        this.engine.markCommandAck(rec.id, { acked: true, boot: rec.boot, at: rec.at });
        this._persist();
      });
      this.fleet.on('generation', (info) => this.emit('generation', info));
      this.fleet.on('gap', (info) => this.emit('gap', info));
      this.fleet.on('link', (info) => this.emit('link', info));
    }
    this._persistQueued = false;
  }

  async start() {
    if (this.fleet) await this.fleet.start();
    this.emit('started');
    return this;
  }

  async stop() {
    if (this.fleet) await this.fleet.close();
    this._persist();
  }

  _handleObservation(env) {
    let result;
    try {
      result = this.engine.ingestObservation(env);
      this.engine.afterObservation();
    } catch (err) {
      this.logger?.warn?.('[service] 观测处理失败', err?.stack || err?.message);
      result = { error: err.message };
    }
    this._persist();
    this.emit('observation', env, result, this.engine);
    return result;
  }

  _persist() {
    if (!this.store) return;
    try { this.store.save(this.engine.snapshot()); } catch (err) {
      this.logger?.warn?.('[service] 台账写入失败', err?.message);
    }
  }

  // 轮询等待引擎状态满足谓词（场景测试与编排用）。
  async waitFor(predicate, { timeoutMs = 4000, intervalMs = 15, label = 'condition' } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let value;
      try { value = predicate(this.engine); } catch { value = false; }
      if (value) return value;
      if (Date.now() >= deadline) {
        throw new Error(`等待条件超时: ${label}`);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  // 发送引擎产生的设备命令规格：{ device, message }[] 或单个。
  async _dispatch(specOrList) {
    const specs = Array.isArray(specOrList) ? specOrList : [specOrList];
    const acks = [];
    for (const spec of specs) {
      if (!spec?.device || !spec?.message) continue;
      const ack = this.fleet
        ? await this.fleet.command(spec.device, spec.message)
        : { acked: false, reason: 'no-fleet' };
      this.engine.markCommandAck(spec.message.id, ack);
      acks.push({ device: spec.device, id: spec.message.id, ...ack });
    }
    this._persist();
    return acks;
  }

  async sendDeviceCommand(deviceId, message, opts) {
    const ack = this.fleet ? await this.fleet.command(deviceId, message, opts) : { acked: false, reason: 'no-fleet' };
    this.engine.markCommandAck(message.id, ack);
    this._persist();
    return ack;
  }

  // ---------- 柜台操作（薄封装：引擎决策 + 设备下发 + 台账） ----------

  registerIntake(input) { const r = this.engine.registerIntake(input); this._persist(); this.emit('change', 'intake'); return r; }
  planAllocation(input) { return this.engine.planAllocation(input); }
  planGroup(input) { return this.engine.planGroup(input); }
  allocate(input) { const r = this.engine.allocate(input); this._persist(); this.emit('change', 'allocation'); return r; }

  async direct(input) {
    const r = this.engine.direct(input);
    if (r.command) await this._dispatch(r.command);
    this._persist(); this.emit('change', 'direction');
    return r;
  }

  placeCover(input) { const r = this.engine.placeCover(input); this._persist(); this.emit('change', 'cover'); return r; }
  removeCover(coverId, operator) { const r = this.engine.removeCover(coverId, operator); this._persist(); return r; }

  async requestTransfer(input) {
    const r = this.engine.requestTransfer(input);
    await this._dispatch(r.commands);
    this._persist(); this.emit('change', 'transfer');
    return r;
  }

  confirmMoveReceived(input) { const r = this.engine.confirmMoveReceived(input); this._persist(); this.emit('change', 'transfer-confirm'); return r; }

  async unlockBay(input) {
    const r = this.engine.unlockBay(input);
    const ack = await this._dispatch(r.command);
    this._persist(); this.emit('change', 'unlock');
    return { ...r, acks: ack };
  }

  async lockBay(input) {
    const r = this.engine.lockBay(input);
    const ack = await this._dispatch(r.command);
    this._persist();
    return { ...r, acks: ack };
  }

  startPickup(input) { const r = this.engine.startPickup(input); this._persist(); return r; }
  async completePickup(input = {}) {
    // 设备观测经独立通道异步到达；给调用方一个可选的短暂等待窗口（默认立即判定）。
    const waitMs = Math.max(0, Number(input.waitMs ?? 0));
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        const r = this.engine.completePickup(input);
        this._persist(); this.emit('change', 'pickup-completed');
        return r;
      } catch (err) {
        if (err.code !== 'PICKUP_GATES_NOT_MET' || Date.now() >= deadline) throw err;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  }

  // 一步式领取：建会话 → （可选）发开锁 → 等待新鲜证据 → 完成。
  // 证据由设备观测异步到达；waitMs 内轮询重估。
  async executePickup({ receiptId, terminal = null, operator = null, waitMs = 0, unlock = true } = {}) {
    const started = this.engine.startPickup({ receiptId, terminal, operator });
    const sessionId = started.session.id;
    if (unlock && started.session.bay) {
      await this.unlockBay({ bayId: started.session.bay, receiptId, terminal, operator });
    }
    const deadline = Date.now() + waitMs;
    let lastDecision = started.decision;
    for (;;) {
      const session = this.engine.sessions.get(sessionId);
      lastDecision = this.engine.evaluatePickup(session);
      if (lastDecision.allowed) {
        return this.completePickup({ sessionId });
      }
      if (Date.now() >= deadline) {
        const err = new DomainError('PICKUP_GATES_NOT_MET', '等待证据超时，领取未放行', { blockers: lastDecision.blockers, checks: lastDecision.checks });
        throw err;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  pickupHistory(receiptId) { return this.engine.pickupHistory(receiptId); }
  screenHistory(screenId) { return this.engine.screenHistory(screenId); }
  state() { return this.engine.publicState(); }
  snapshot() { return this.engine.snapshot(); }
  devices() { return this.fleet ? this.fleet.status() : {}; }

  // 设备确认回执流水（含 history 补回的确认），供测试/排障。
  ackLog = [];

  // ---------- 中心链路 / 离线晚班 / 对账 ----------

  setCenterOnline(online) {
    const r = this.engine.setCenterOnline(online);
    this.center.online = online;
    if (online) this.flushOutbox();
    this._persist();
    return r;
  }

  flushOutbox() {
    if (!this.center.online) return { pushed: 0 };
    const bundle = this.engine.centerExport();
    const before = this.center.records.length;
    this.center.push(bundle);
    this.engine.outbox.length = 0;
    this._persist();
    return { pushed: this.center.records.length - before };
  }

  reconcile(centerSnapshot = null) {
    const snapshot = centerSnapshot ?? (this.center.online ? this.center.snapshot() : null);
    const report = this.engine.buildReconciliation(snapshot);
    this._persist();
    return report;
  }
}

export { DomainError };
