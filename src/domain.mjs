// 共享维修间 · 本地交接领域引擎（不依赖网络，可直接单测）。
//
// 关键事实分层（任何一层都不能被另一层冒充）：
//   1. 屏的“下发确认”(received) 只证明设备收到请求；
//   2. 只有 display 观测里 optical=true 且内容匹配，才证明文字真的在某页/某格可读；
//   3. 门传感器只证明门动过；内件是否移走只看独立托盘读数或巡检扫码；
//   4. 历史领取的选择快照不可被后来的新图/新位置改写；
//   5. 同一“仍可见的位置”同一时刻只能有一个有效领用授权；
//   6. 新借件的完成必须有本次交易之后的新鲜移出证据，历史扫码只是旧事实。

import { createHash } from 'node:crypto';

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export const sha12 = (value) => createHash('sha256').update(value).digest('hex').slice(0, 12);

// 一个“被用户读到的指示位置”的槽位标识。
// 老整页屏一次只有一整页：槽位是 screen:<id>:full（页内指向某个 bay）；
// 新屏可单区刷新：每个 zone 一个槽位；纸质临时屏是独立表面 paper:<cover>:<bay>。
export function locationSlot({ surface = 'screen', screenId = null, zone = 'full', coverId = null, bay = null, segment = null }) {
  if (surface === 'paper') return `paper:${coverId}:${bay}${segment ? `:${segment}` : ''}`;
  if (zone && zone !== 'full') return `screen:${screenId}:zone:${zone}${segment ? `:${segment}` : ''}`;
  return `screen:${screenId}:full`;
}

const nowOf = (body, env) => (Number.isFinite(body?.at) ? body.at : Number.isFinite(env?.at) ? env.at : 0);

export class HandoverEngine {
  constructor(station = {}) {
    this.station = station;
    this.p = station.parameters ?? {};
    this.clock = 0;
    this.seq = 0;

    this.observations = [];
    this.obsKeys = new Set();
    this.domainEvents = [];

    this.areas = new Map();      // areaId -> {id, bays:[], display, canSplit}
    this.screens = new Map();   // screenId -> screen
    this.bays = new Map();      // bayId -> bay
    this.assets = new Map();    // assetId -> asset
    this.receipts = new Map();  // receiptId -> receipt
    this.assignments = new Map();
    this.instructions = [];     // 只追加的屏面指示记录（历史不可变）
    this.authorizations = new Map();
    this.slotIndex = new Map(); // slot -> authId（仅 active）
    this.transfers = new Map();
    this.covers = new Map();
    this.sessions = new Map();
    this.selections = new Map(); // receiptId -> 最近一笔“领取当时选择”的冻结快照
    this.pickupRecords = new Map(); // receiptId -> 完成记录
    this.lockCommands = [];
    this.lockEvents = [];
    this.commandLog = [];
    this.outbox = [];
    this.reconciliations = [];
    this.centerOnline = true;

    this._initLayout();
    this._seedPrior();
  }

  // ---------- 基础工具 ----------

  nextId(prefix) {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  log(type, payload = {}) {
    const evt = { seq: this.seq, at: this.clock, type, ...payload };
    this.domainEvents.push(evt);
    return evt;
  }

  deviceMode(deviceId) {
    const entry = (this.station.devices ?? []).find(([id]) => id === deviceId);
    return entry?.[1] ?? null;
  }

  // old7 -> old-screen，new8 -> new-screen（台架命名约定；可用 parameters.screenDevice 覆盖）
  screenDeviceId(screenId) {
    const override = this.p.screenDevice?.[screenId];
    if (override) return override;
    const derived = `${String(screenId).replace(/\d+$/, '')}-screen`;
    if ((this.station.devices ?? []).some(([id]) => id === derived)) return derived;
    return derived;
  }

  roleDevice(role) {
    const map = this.p.deviceRoles ?? {
      screenOld: 'old-screen',
      screenNew: 'new-screen',
      lock: 'latch',
      inspector: 'console',
    };
    return map[role] ?? null;
  }

  _initLayout() {
    const cabinets = this.p.cabinet ?? {};
    const longBays = new Set(this.p.around?.longBays ?? []);
    for (const [areaId, cfg] of Object.entries(cabinets)) {
      const area = { id: areaId, bays: [...(cfg.bays ?? [])], display: cfg.display, canSplit: !!cfg.canSplit };
      this.areas.set(areaId, area);
      const screenId = cfg.display;
      if (screenId && !this.screens.has(screenId)) {
        const deviceId = this.screenDeviceId(screenId);
        this.screens.set(screenId, {
          id: screenId,
          area: areaId,
          deviceId,
          transportMode: this.deviceMode(deviceId),
          capability: /^new/i.test(screenId) ? 'zone' : 'full',
          generation: null,
          health: 'unknown', // unknown | ok | cold | frozen
          lastOpticalAt: null,
          readbacks: [],
        });
      }
      for (const bayId of area.bays ?? []) {
        this.bays.set(bayId, {
          id: bayId,
          area: areaId,
          screenId,
          long: longBays.has(bayId),
          canSplit: area.canSplit,
          segments: new Map(),
          physical: null, // 最近一次独立托盘读数 {weight,tags,at,key}
          door: null,     // 最近一次门传感器事件
        });
      }
    }
  }

  // 合成资料里的“此前管理员已指明”的旧领取事实：old-A / spanner-7 / n1 / old7 的 seat17 页。
  _seedPrior() {
    const pr = this.p.prior;
    if (!pr) return;
    if (!this.assets.has(pr.asset)) {
      this.assets.set(pr.asset, {
        id: pr.asset, name: pr.asset, size: 'tool', weight: 1.65, tags: [pr.asset],
        status: 'in-circulation', registeredAt: 0, physicalBay: pr.bay, physicalAt: null, origin: 'prior',
      });
    }
    const receiptId = pr.ticket;
    this.receipts.set(receiptId, {
      id: receiptId, assetId: pr.asset, terminal: null, status: 'directed',
      createdAt: 0, origin: 'prior', heldThrough: pr.heldThrough ?? null,
    });
    const screenId = this.bays.get(pr.bay)?.screenId ?? 'old7';
    const instr = this._addInstruction({
      id: `seed-${receiptId}-seat17`,
      source: 'prior-admin',
      screenId,
      surface: 'screen',
      mode: 'full',
      zone: 'full',
      pageId: 'seat17',
      digest: sha12('seat17'),
      summary: 'seat17',
      lines: ['历史指明：回执 ' + receiptId, '工具 ' + pr.asset, '请开 ' + pr.bay + ' 格口'],
      receiptId, assetId: pr.asset, bay: pr.bay, segment: null,
      status: 'pending-optical', issuedAt: 0, generation: 6,
      immutable: true,
    });
    const authId = this.nextId('auth');
    const slot = locationSlot({ screenId, zone: 'full', bay: pr.bay });
    this.authorizations.set(authId, {
      id: authId, receiptId, assetId: pr.asset, screenId, surface: 'screen', coverId: null,
      slot, bay: pr.bay, segment: null, instructionId: instr.id, terminal: null,
      state: 'active', opticalConfirmed: false, createdAt: 0, releasedAt: null, releaseReason: null,
      protectedThrough: pr.heldThrough ?? null,
    });
    this.slotIndex.set(slot, authId);
    instr.authorizationId = authId;
    this.log('prior.seeded', { receiptId, assetId: pr.asset, bay: pr.bay, screenId });
  }

  _addInstruction(rec) {
    const instr = {
      id: rec.id ?? this.nextId('page'),
      source: rec.source ?? 'service',
      screenId: rec.screenId ?? null,
      surface: rec.surface ?? 'screen', // screen | paper
      coverId: rec.coverId ?? null,
      mode: rec.mode ?? 'full',         // full | zone
      zone: rec.zone ?? 'full',
      pageId: rec.pageId ?? rec.id,
      digest: rec.digest ?? null,
      summary: rec.summary ?? rec.pageId ?? null,
      lines: rec.lines ?? [],
      receiptId: rec.receiptId ?? null,
      assetId: rec.assetId ?? null,
      bay: rec.bay ?? null,
      segment: rec.segment ?? null,
      status: rec.status ?? 'issued', // issued | sent | confirmed | readback-failed | stale-display | unconfirmed | historical
      issuedAt: rec.issuedAt ?? this.clock,
      opticalConfirmedAt: rec.opticalConfirmedAt ?? null,
      opticalGeneration: rec.generation ?? null,
      generation: rec.generation ?? null,
      readbacks: rec.readbacks ?? [],
      immutable: rec.immutable ?? false,
      observationKey: rec.observationKey ?? null,
      authorizationId: rec.authorizationId ?? null,
    };
    this.instructions.push(instr);
    return instr;
  }

  // ---------- 观测摄入（设备独立推送 / history 补录都走这里，幂等） ----------

  ingestObservation(env) {
    const key = `${env.device ?? '?'}:${env.boot ?? '?'}:${env.position ?? '?'}:${env.kind ?? '?'}`;
    if (this.obsKeys.has(key)) return { duplicate: true, key };
    this.obsKeys.add(key);
    const body = env.body ?? {};
    const at = nowOf(body, env);
    if (Number.isFinite(at)) this.clock = Math.max(this.clock, at);
    const obs = {
      key, device: env.device, boot: env.boot ?? null, position: env.position ?? null,
      kind: env.kind, body, at, receivedAt: env.receivedAt ?? Date.now(),
    };
    this.observations.push(obs);
    if (this.observations.length > 4000) this.observations.splice(0, this.observations.length - 4000);
    this.log('observation', { key, kind: env.kind, at });

    let result = { kind: env.kind };
    switch (env.kind) {
      case 'display': result = { ...result, ...this.ingestDisplay(body, env, obs) }; break;
      case 'door': result = { ...result, ...this.ingestDoor(body, env, obs) }; break;
      case 'tray': result = { ...result, ...this.ingestTray(body, env, obs) }; break;
      case 'pickup': result = { ...result, ...this.ingestPickup(body, env, obs) }; break;
      default: break;
    }
    this.reevaluateTransfers();
    return result;
  }

  _sameSlot(i, b) {
    if (i.screenId !== b.screen) return false;
    return i.mode === 'zone'
      ? (b.zone === i.zone || b.zone === i.segment)
      : ((b.zone ?? 'full') === 'full');
  }

  // 按光学回读的内容摘要（current/pageId/digest）寻址到具体指示（含历史指示）。
  _findInstructionByContent(b) {
    const content = [b.current, b.pageId, b.digest].filter((v) => v != null && v !== '');
    if (!content.length) return null;
    const candidates = this.instructions
      .filter((i) => this._sameSlot(i, b))
      .sort((a, c) => c.issuedAt - a.issuedAt || c.id.localeCompare(a.id));
    return candidates.find((i) => content.includes(i.pageId) || (i.digest && content.includes(i.digest)) || (i.summary && content.includes(i.summary))) ?? null;
  }

  // 该屏/区当前尚在等待光学确认的最新指示。
  _latestPendingInstructionForSlot(b) {
    return this.instructions
      .filter((i) => this._sameSlot(i, b))
      .filter((i) => ['issued', 'sent', 'pending-optical', 'readback-failed', 'stale-display'].includes(i.status))
      .sort((a, c) => c.issuedAt - a.issuedAt || c.id.localeCompare(a.id))[0] ?? null;
  }

  _failAuthorizationForInstruction(instr, reason) {
    if (!instr.authorizationId) return;
    const auth = this.authorizations.get(instr.authorizationId);
    if (auth && (auth.state === 'directing' || auth.state === 'active')) {
      auth.state = 'failed';
      auth.releaseReason = reason;
      if (this.slotIndex.get(auth.slot) === auth.id) this.slotIndex.delete(auth.slot);
    }
  }

  ingestDisplay(b, env, obs) {
    const screenId = b.screen;
    let scr = this.screens.get(screenId);
    if (!scr) {
      scr = { id: screenId, area: null, deviceId: env.device ?? this.screenDeviceId(screenId), transportMode: null,
        capability: /^new/i.test(screenId) ? 'zone' : 'full', generation: null, health: 'unknown',
        lastOpticalAt: null, readbacks: [] };
      this.screens.set(screenId, scr);
    }
    if (b.generation != null) scr.generation = b.generation;
    scr.lastOpticalAt = b.at ?? this.clock;
    scr.readbacks.push({ at: b.at ?? this.clock, optical: !!b.optical, generation: b.generation ?? null, current: b.current ?? null, zone: b.zone ?? null });
    if (scr.readbacks.length > 200) scr.readbacks.shift();

    // 第一优先：内容寻址命中某条指示（历史页或本次下发页）。
    let matched = this._findInstructionByContent(b);
    let matchedId = matched?.id ?? null;
    let confirmed = false;
    let mismatch = false;

    if (matched) {
      matched.readbacks.push({ at: b.at ?? this.clock, optical: !!b.optical, current: b.current ?? null, generation: b.generation ?? null, key: obs.key });
      if (b.optical) {
        if (matched.status !== 'confirmed') {
          matched.status = 'confirmed';
          matched.opticalConfirmedAt = b.at ?? this.clock;
          matched.opticalGeneration = b.generation ?? null;
          confirmed = true;
          this._activateAuthorization(matched);
          this.log('instruction.confirmed', { instructionId: matched.id, screen: screenId, at: b.at });
        }
        if (scr.health === 'cold' || scr.health === 'frozen' || scr.health === 'unknown') scr.health = 'ok';
      } else {
        // optical=false：光学回读未能确认文字（冷天残影/读不到），绝不能当作已显示。
        if (['issued', 'sent', 'pending-optical'].includes(matched.status)) matched.status = 'readback-failed';
        matched.lastNegativeAt = b.at ?? this.clock;
        scr.health = 'cold';
        this.log('display.readback-failed', { instructionId: matched.id, screen: screenId, at: b.at });
      }
    } else if (!b.optical) {
      // 没有内容命中且回读失败：若有等待中的指示，记为读回失败；否则留作设备事实。
      const pending = this._latestPendingInstructionForSlot(b);
      if (pending) {
        pending.readbacks.push({ at: b.at ?? this.clock, optical: false, current: b.current ?? null, generation: b.generation ?? null, key: obs.key });
        if (['issued', 'sent', 'pending-optical'].includes(pending.status)) pending.status = 'readback-failed';
        pending.lastNegativeAt = b.at ?? this.clock;
        this._failAuthorizationForInstruction(pending, 'optical-readback-failed');
        matched = pending; matchedId = pending.id;
      }
      scr.health = 'cold';
      this.log('display.readback-unconfirmed', { screen: screenId, at: b.at, current: b.current ?? null });
    } else {
      // 光学成功但内容对不上任何已知页，而该槽位有等待中的新指示：
      // 这正是“刷新 received 正常、屏却冻结在旧图”的情形 → 证伪本次指示，不得授权。
      const pending = this._latestPendingInstructionForSlot(b);
      if (pending) {
        mismatch = true;
        pending.readbacks.push({ at: b.at ?? this.clock, optical: true, current: b.current ?? null, generation: b.generation ?? null, key: obs.key });
        pending.status = 'stale-display';
        pending.observedCurrent = b.current ?? null;
        scr.health = 'frozen';
        this._failAuthorizationForInstruction(pending, 'optical-shows-stale-page');
        matched = pending; matchedId = pending.id;
        this.log('display.stale-content', { instructionId: pending.id, expected: pending.pageId, observed: b.current, at: b.at });
      } else {
        // 无主的设备屏面事实（如台架时间线里的 seat17/spare 环境观测），原样留存。
        const rec = this._addInstruction({
          source: 'device-observation', screenId, mode: b.zone && b.zone !== 'full' ? 'zone' : 'full',
          zone: b.zone ?? 'full', pageId: b.current ?? null, summary: b.current ?? null,
          bay: b.zone && b.zone !== 'full' ? b.zone : null,
          status: 'confirmed', opticalConfirmedAt: b.at ?? this.clock, generation: b.generation ?? null,
          observationKey: obs.key, immutable: true,
        });
        matchedId = rec.id;
        scr.health = 'ok';
        this.log('screen.fact', { screen: screenId, page: b.current, at: b.at });
      }
    }

    if (b.optical && !mismatch && scr.health === 'cold') scr.health = 'ok';
    if (b.optical && !mismatch && scr.health === 'unknown') scr.health = 'ok';

    // 纸质临时屏实际遮住旧屏的核验也走 display.optical（带 cover 标记或 current 指向纸页）。
    const coverSignal = b.cover ?? b.coveredBy ?? (b.covered ? true : null);
    let coverId = null;
    if (coverSignal != null) coverId = this._verifyCoverSignal(screenId, coverSignal, b, obs);

    return { instructionId: matchedId, confirmed, mismatch, coverId, optical: !!b.optical };
  }

  _activateAuthorization(instr) {
    if (!instr.authorizationId) return;
    const auth = this.authorizations.get(instr.authorizationId);
    if (!auth || auth.state === 'released' || auth.state === 'consumed') return;
    auth.opticalConfirmed = true;
    auth.confirmedAt = instr.opticalConfirmedAt;
    auth.state = 'active';
    this.slotIndex.set(auth.slot, auth.id);
  }

  _verifyCoverSignal(screenId, signal, b, obs) {
    for (const cover of this.covers.values()) {
      if (cover.screenId !== screenId) continue;
      const matchesNumber = signal === true || signal === cover.paperNumber || String(signal) === String(cover.paperNumber);
      const matchesPage = cover.paperInstructionIds?.some((iid) => {
        const ins = this.instructions.find((x) => x.id === iid);
        return ins && [b.current, b.pageId].includes(ins.pageId);
      });
      if (matchesNumber || matchesPage) {
        if (!cover.verified) {
          cover.verified = true;
          cover.verifiedAt = b.at ?? this.clock;
          cover.verificationKey = obs.key;
          this.log('cover.verified', { coverId: cover.id, screen: screenId, at: cover.verifiedAt });
        }
        return cover.id;
      }
    }
    return null;
  }

  ingestDoor(b, env, obs) {
    const ev = {
      kind: 'door', key: obs.key, bay: b.bay, lockBoot: b.lockBoot ?? null, unlatched: !!b.unlatched,
      at: b.at ?? this.clock, deviceBoot: env.boot ?? null,
    };
    this.lockEvents.push(ev);
    if (this.lockEvents.length > 2000) this.lockEvents.shift();
    const bay = this.bays.get(b.bay);
    if (bay) bay.door = ev;

    // 与该格最近的 unlock 命令及其 received 代次相互核对。
    const cmd = [...this.lockCommands].reverse().find((c) => c.bay === b.bay && c.op === 'unlock' && c.logicalAt <= ev.at + 0.001);
    const bootConsistent = !!(cmd && cmd.ackBoot != null && b.lockBoot != null && cmd.ackBoot === b.lockBoot);
    const bodyBootMatchesDevice = b.lockBoot == null || env.boot == null || b.lockBoot === env.boot;
    ev.matchedUnlockId = cmd?.id ?? null;
    ev.bootConsistent = bootConsistent;
    ev.generationConsistent = bodyBootMatchesDevice;
    this.log('door.observed', { bay: b.bay, unlatched: ev.unlatched, bootConsistent, at: ev.at });
    return { door: ev };
  }

  ingestTray(b, env, obs) {
    const reading = {
      key: obs.key, bay: b.bay, weight: Number.isFinite(b.weight) ? b.weight : null,
      tags: Array.isArray(b.tags) ? [...b.tags] : [], at: b.at ?? this.clock,
    };
    const bay = this.bays.get(b.bay);
    if (bay) {
      bay.physical = reading;
      bay.trayReadings = bay.trayReadings ?? [];
      bay.trayReadings.push(reading);
      if (bay.trayReadings.length > 200) bay.trayReadings.shift();
    }
    for (const tag of reading.tags) {
      const asset = this.assets.get(tag);
      if (asset) { asset.physicalBay = b.bay; asset.physicalAt = reading.at; }
    }
    this.log('tray.reading', { bay: b.bay, weight: reading.weight, tags: reading.tags, at: reading.at });
    return { tray: reading };
  }

  // 某格历史上是否曾被独立托盘证明含该件（用于“迁移前源格确实有货”）。
  trayEverContained(bayId, assetId) {
    const bay = this.bays.get(bayId);
    return (bay?.trayReadings ?? []).some((r) => r.tags.includes(assetId));
  }

  ingestPickup(b, env, obs) {
    const receiptId = b.receipt;
    if (!receiptId) return { ignored: true, reason: 'pickup 缺少 receipt' };
    let receipt = this.receipts.get(receiptId);
    if (!receipt) {
      receipt = { id: receiptId, assetId: b.asset ?? null, terminal: b.terminal ?? null, status: 'observed', createdAt: b.at ?? this.clock, origin: 'device' };
      this.receipts.set(receiptId, receipt);
      if (b.asset && !this.assets.has(b.asset)) {
        this.assets.set(b.asset, { id: b.asset, name: b.asset, size: 'tool', weight: null, tags: [b.asset], status: 'registered', registeredAt: b.at ?? this.clock, physicalBay: b.bay ?? null, origin: 'device' });
      }
    }
    if (b.terminal) receipt.terminal = b.terminal;
    receipt.lastObservedAt = b.at ?? this.clock;

    // 终端明确确认换格后的新位置（docs: move-received）。这是位置改变的终端身份确认，不是取走证据。
    if (b.phase === 'move-received') {
      const transfer = [...this.transfers.values()]
        .filter((t) => t.receiptId === receiptId)
        .sort((a, c) => c.createdAt - a.createdAt)
        .find((t) => t.toBay === b.bay || !b.bay);
      const confirmation = { at: b.at ?? this.clock, terminal: b.terminal ?? receipt.terminal, bay: b.bay ?? null, key: obs.key };
      receipt.moveConfirmations = receipt.moveConfirmations ?? [];
      receipt.moveConfirmations.push(confirmation);
      if (transfer) {
        transfer.terminalConfirmedAt = confirmation.at;
        transfer.terminal = confirmation.terminal;
        transfer.gates.terminalConfirmed = true;
        this._markMoveTiming(transfer, confirmation.at);
        transfer.events.push({ at: confirmation.at, type: 'move-received', terminal: confirmation.terminal, bay: confirmation.bay, key: obs.key });
        this.evaluateTransfer(transfer);
        this.log('transfer.terminal-confirmed', { transferId: transfer.id, receiptId, bay: b.bay, terminal: confirmation.terminal, at: confirmation.at });
      }
      return { moveReceived: true, transferId: transfer?.id ?? null, confirmation };
    }

    // 普通领取/巡检上报：固化“领取当时选了哪件货、哪面屏、哪个格口”。
    const linked = this._linkSelectionDirection(receiptId, b);
    const selection = {
      receiptId,
      assetId: b.asset ?? receipt.assetId ?? null,
      terminal: b.terminal ?? receipt.terminal ?? null,
      bay: b.bay ?? linked?.bay ?? null,
      reportedAt: b.at ?? this.clock,
      actual: typeof b.actual === 'boolean' ? b.actual : null,
      scanId: b.scanId ?? null,
      sourceKey: obs.key,
      direction: linked ? this._directionSnapshot(linked) : null,
    };
    // 同一回执保留首次选择为历史快照；后续上报追加时间线，但不覆盖首次。
    if (!this.selections.has(receiptId)) this.selections.set(receiptId, selection);
    else this.selections.get(receiptId).updates = [...(this.selections.get(receiptId).updates ?? []), selection];

    // actual=true 的巡检扫码可作为独立移出/在件证据；actual=false 只是未证实的终端声称。
    if (b.actual === true) {
      this._recordEvidence({ kind: 'inspection-scan', at: selection.reportedAt, receiptId, assetId: selection.assetId, bay: selection.bay, terminal: selection.terminal, key: obs.key, raw: b });
      this.log('scan.actual', { receiptId, asset: selection.assetId, bay: selection.bay, at: selection.reportedAt });
    } else if (b.actual === false) {
      this.log('pickup.unconfirmed-claim', { receiptId, bay: selection.bay, at: selection.reportedAt });
    }
    return { selection };
  }

  _linkSelectionDirection(receiptId, b) {
    const at = b.at ?? this.clock;
    const candidates = this.instructions
      .filter((i) => i.receiptId === receiptId)
      .filter((i) => i.opticalConfirmedAt != null && i.opticalConfirmedAt <= at + 0.001)
      .sort((a, c) => c.opticalConfirmedAt - a.opticalConfirmedAt);
    return candidates.find((i) => (b.bay ? i.bay === b.bay : true)) ?? candidates[0] ?? null;
  }

  _directionSnapshot(instr) {
    if (!instr) return null;
    const screen = this.screens.get(instr.screenId);
    return {
      instructionId: instr.id,
      screenId: instr.screenId,
      screenCapability: screen?.capability ?? instr.mode,
      surface: instr.surface,
      coverId: instr.coverId,
      pageId: instr.pageId,
      digest: instr.digest,
      summary: instr.summary,
      zone: instr.zone,
      bay: instr.bay,
      segment: instr.segment,
      opticalConfirmedAt: instr.opticalConfirmedAt,
      generation: instr.opticalGeneration ?? instr.generation,
    };
  }

  _recordEvidence(e) {
    this.evidence = this.evidence ?? [];
    this.evidence.push(e);
    if (this.evidence.length > 4000) this.evidence.splice(0, this.evidence.length - 4000);
    return e;
  }

  // ---------- 柜台操作：寄存 / 分配 ----------

  registerIntake(input) {
    const { assetId, size = 'tool', weight = null, name = null, tags = null, receiptId = null, operator = 'counter' } = input ?? {};
    if (!assetId || typeof assetId !== 'string') throw new DomainError('BAD_REQUEST', '缺少新件号 assetId');
    if (this.assets.has(assetId)) throw new DomainError('ASSET_EXISTS', `件号 ${assetId} 已登记`, { assetId });
    const asset = {
      id: assetId, name: name ?? assetId, size, weight,
      tags: Array.isArray(tags) && tags.length ? tags : [assetId],
      status: 'registered', registeredAt: this.clock, physicalBay: null, physicalAt: null, origin: 'counter', operator,
    };
    this.assets.set(assetId, asset);
    const rid = receiptId ?? `loan-${assetId}`;
    if (!this.receipts.has(rid)) {
      this.receipts.set(rid, { id: rid, assetId, terminal: null, status: 'registered', createdAt: this.clock, origin: 'counter', operator });
    }
    this.outbox.push({ kind: 'intake', at: this.clock, assetId, receiptId: rid });
    this.log('intake.registered', { assetId, size, receiptId: rid, operator });
    return { asset: { ...asset }, receipt: { ...this.receipts.get(rid) } };
  }

  // 评估一个格口当前能否放某件货；返回阻断码列表（不抛异常，便于柜台看到可选项）。
  inspectBayForAsset(bayId, asset) {
    const bay = this.bays.get(bayId);
    if (!bay) throw new DomainError('UNKNOWN_BAY', `未知格口 ${bayId}`, { bayId });
    const blockers = [];
    if (asset?.size === 'long' && !bay.long) blockers.push('LONG_BAY_REQUIRED');
    const physical = bay.physical;
    if (physical) {
      const others = physical.tags.filter((t) => t !== asset?.id);
      if (others.length) blockers.push('PHYSICALLY_OCCUPIED', );
      if (physical.weight != null && physical.weight > 0.1 && !physical.tags.includes(asset?.id)) {
        if (!blockers.includes('PHYSICALLY_OCCUPIED')) blockers.push('PHYSICALLY_OCCUPIED');
      }
    }
    const activeAuths = [...this.authorizations.values()].filter((a) => a.state === 'active' && a.bay === bayId);
    for (const a of activeAuths) {
      if (a.receiptId !== this._receiptOfAsset(asset?.id)) blockers.push('ACTIVE_DIRECTION', );
    }
    const openTransfers = [...this.transfers.values()].filter((t) => t.fromBay === bayId && !['completed', 'cancelled'].includes(t.status));
    if (openTransfers.length) blockers.push('TRANSFER_IN_PROGRESS');
    const screen = this.screens.get(bay.screenId);
    if (screen?.health === 'cold' && !this._activeCoverForScreen(bay.screenId)) blockers.push('SCREEN_COLD_UNCONFIRMED');
    return { bay, blockers: [...new Set(blockers)], activeAuths: activeAuths.map((a) => a.id) };
  }

  _receiptOfAsset(assetId) {
    for (const r of this.receipts.values()) if (r.assetId === assetId) return r.id;
    return null;
  }

  planAllocation({ assetId, size = null } = {}) {
    const asset = this.assets.get(assetId) ?? (size ? { id: assetId, size } : null);
    if (!asset) throw new DomainError('UNKNOWN_ASSET', `未知件号 ${assetId}，请先现场寄存登记`, { assetId });
    const options = [...this.bays.values()].map((bay) => {
      const inspection = this.inspectBayForAsset(bay.id, asset);
      const screen = this.screens.get(bay.screenId);
      return {
        bayId: bay.id, area: bay.area, screenId: bay.screenId, screenCapability: screen?.capability ?? 'full',
        long: bay.long, splittable: bay.canSplit, free: inspection.blockers.length === 0, blockers: inspection.blockers,
      };
    });
    options.sort((a, b) => Number(b.free) - Number(a.free) || (b.long ? 1 : 0) - (a.long ? 1 : 0) || a.bayId.localeCompare(b.bayId));
    return { assetId, options, recommended: options.find((o) => o.free)?.bayId ?? null };
  }

  allocate({ assetId, receiptId = null, bayId, segment = null, operator = 'counter' } = {}) {
    const asset = this.assets.get(assetId);
    if (!asset) throw new DomainError('UNKNOWN_ASSET', `未知件号 ${assetId}`, { assetId });
    const rid = receiptId ?? this._receiptOfAsset(assetId) ?? `loan-${assetId}`;
    if (!this.receipts.has(rid)) this.receipts.set(rid, { id: rid, assetId, terminal: null, status: 'registered', createdAt: this.clock, origin: 'counter', operator });
    const bay = this.bays.get(bayId);
    if (!bay) throw new DomainError('UNKNOWN_BAY', `未知格口 ${bayId}`, { bayId });
    if (segment && !bay.canSplit) throw new DomainError('SPLIT_NOT_SUPPORTED', `格口 ${bayId} 所在柜区不支持拆分`, { bayId, segment });
    const inspection = this.inspectBayForAsset(bayId, asset);
    const id = this.nextId('assign');
    const assignment = {
      id, assetId, receiptId: rid, bay: bayId, segment, operator,
      status: inspection.blockers.length ? 'blocked' : 'reserved',
      blockers: inspection.blockers, createdAt: this.clock,
    };
    this.assignments.set(id, assignment);
    this.log('allocation.created', { assignmentId: id, assetId, receiptId: rid, bay: bayId, segment, status: assignment.status, blockers: assignment.blockers });
    return { assignment: { ...assignment }, ready: assignment.status === 'reserved', inspection };
  }

  // 组别规划：一组（可能是同一长格拆成两部分的）领用，逐成员判断“现在能否给出可确认的自助指示”。
  // 允许柜台先完成可明确指示的部分；被占/不可独立指认的部分给出换格或当班等候建议。
  planGroup({ members = [] } = {}) {
    const results = members.map((m) => {
      const receipt = this.receipts.get(m.receiptId);
      if (!receipt) {
        return { receiptId: m.receiptId, ready: false, blockers: [{ code: 'UNKNOWN_RECEIPT' }], action: 'register-intake-first' };
      }
      const asset = this.assets.get(receipt.assetId);
      const bayId = m.bayId ?? null;
      const bay = bayId ? this.bays.get(bayId) : null;
      const blockers = [];
      if (!bay) blockers.push({ code: 'UNKNOWN_BAY', bayId });
      const screen = bay ? this.screens.get(bay.screenId) : null;

      if (bay && asset) {
        const inspection = this.inspectBayForAsset(bayId, asset);
        for (const code of inspection.blockers) blockers.push({ code, detail: code === 'PHYSICALLY_OCCUPIED' ? { tags: bay.physical?.tags ?? [] } : {} });
      }

      // 老整页屏 + 分段：屏幕级槽位只能承载一笔有效指示；若组内已有另一成员占同屏槽，判不可并行自助。
      const mode = screen?.capability ?? 'full';
      const zone = mode === 'zone' ? (m.segment ?? bayId) : 'full';
      const slot = locationSlot({ screenId: bay?.screenId, zone, bay: bayId, segment: m.segment });
      const occId = this.slotIndex.get(slot);
      const occ = occId ? this.authorizations.get(occId) : null;
      if (occ && occ.receiptId !== m.receiptId && ['active', 'directing'].includes(occ.state)) {
        blockers.push({ code: 'DOUBLE_AUTHORIZATION', slot, occupant: occ.receiptId });
      }
      if (m.segment && mode === 'full' && members.filter((x) => x.bayId === bayId && x.segment).length > 1) {
        blockers.push({
          code: 'OLD_FULL_SCREEN_CANNOT_INDEPENDENTLY_DIRECT_TWO',
          screenId: bay?.screenId,
          detail: '老整页屏一次只有一页，无法同时为两个部分独立指认两笔取用',
        });
      }

      let action = 'direct-and-serve';
      const codes = blockers.map((b) => b.code);
      if (codes.includes('UNKNOWN_RECEIPT')) action = 'register-intake-first';
      else if (codes.includes('OLD_FULL_SCREEN_CANNOT_INDEPENDENTLY_DIRECT_TWO')) action = 'use-paper-screen-or-zone-screen-or-counter-assist';
      else if (codes.includes('DOUBLE_AUTHORIZATION')) action = 'transfer-occupant-or-wait-shift';
      else if (codes.includes('ACTIVE_DIRECTION') || codes.includes('TRANSFER_IN_PROGRESS') || codes.includes('PHYSICALLY_OCCUPIED')) action = 'transfer-occupant-to-verified-row-or-wait-shift';
      else if (codes.includes('LONG_BAY_REQUIRED')) action = 'choose-long-bay';
      else if (codes.includes('SCREEN_COLD_UNCONFIRMED')) action = 'place-verified-paper-cover-or-wait';

      return {
        receiptId: m.receiptId, assetId: receipt.assetId, bayId, segment: m.segment ?? null,
        screenId: bay?.screenId ?? null, screenCapability: mode, slot,
        ready: blockers.length === 0, blockers, action,
      };
    });
    return {
      at: this.clock,
      members: results,
      completable: results.filter((r) => r.ready).map((r) => r.receiptId),
      blocked: results.filter((r) => !r.ready).map((r) => ({ receiptId: r.receiptId, action: r.action, codes: r.blockers.map((b) => b.code) })),
      policy: this.policyWindows(),
    };
  }

  // 合成资料里的时间窗/期限参数（供柜台提示与审计，不替代证据闸门）。
  policyWindows() {
    const p = this.p;
    return {
      priorHeldThrough: p.prior?.heldThrough ?? null,
      nextDeadlineBy: p.next?.by ?? null,
      nextSize: p.next?.size ?? null,
      coverWindow: p.cover ? { from: p.cover.from, until: p.cover.until, one: p.cover.one } : null,
      temporary: p.temporary ?? null,
      moveConfirmLatest: p.around?.moveConfirmLatest ?? null,
      longBays: p.around?.longBays ?? [],
    };
  }

  // ---------- 屏面指示（下发 + 光学确认） ----------

  _pageContent({ receiptId, assetId, bay, segment, title, lines }) {
    const receipt = this.receipts.get(receiptId);
    const asset = this.assets.get(assetId);
    const finalLines = lines ?? [
      title ?? '工具领取指引',
      `回执 ${receiptId}${receipt?.terminal ? ` · 终端 ${receipt.terminal}` : ''}`,
      `件号 ${assetId}${asset?.name && asset.name !== assetId ? `（${asset.name}）` : ''}`,
      `请到 ${bay}${segment ? ` / ${segment}` : ''} 格口取用`,
    ];
    const canonical = JSON.stringify({ receiptId, assetId, bay, segment, lines: finalLines });
    return { lines: finalLines, digest: sha12(canonical), pageId: `page-${sha12(canonical)}` };
  }

  // 为一笔领用建立“屏上可读指示”。surface='screen' 会产生设备下发命令；
  // surface='paper' 表示临时纸质屏（物理放置，靠 display.optical 核验其内容）。
  direct(input) {
    const { receiptId, bayId, segment = null, surface = 'screen', coverId = null, terminal = null, lines = null, title = null, operator = 'counter' } = input ?? {};
    const receipt = this.receipts.get(receiptId);
    if (!receipt) throw new DomainError('UNKNOWN_RECEIPT', `未知回执 ${receiptId}`, { receiptId });
    const assetId = receipt.assetId;
    const bay = this.bays.get(bayId);
    if (!bay) throw new DomainError('UNKNOWN_BAY', `未知格口 ${bayId}`, { bayId });

    let screenId = bay.screenId;
    let mode = this.screens.get(screenId)?.capability ?? 'full';
    if (surface === 'paper') {
      const cover = this.covers.get(coverId);
      if (!cover) throw new DomainError('UNKNOWN_COVER', `纸质临时屏 ${coverId} 不存在`, { coverId });
      if (cover.removedAt != null) throw new DomainError('COVER_REMOVED', `纸质临时屏 ${coverId} 已撤下`, { coverId });
      if (cover.until != null && this.clock > cover.until) {
        throw new DomainError('COVER_EXPIRED', `纸质临时屏 ${coverId} 已于 t=${cover.until} 到期（当前 t=${this.clock}），不能再据此指示`, { coverId, until: cover.until, at: this.clock });
      }
      screenId = cover.screenId;
      mode = 'full';
    }

    // 老整页屏：一次只有一整页，页内可以写明长格的某个部分；
    // 但槽位是屏幕级的 screen:<id>:full，因此同一时刻只能有一笔有效指示
    // （下面的槽位唯一性负责拦截第二笔），无法同时为两个部分独立指认两笔自助领用。
    // 新屏可单区刷新：每个 zone/segment 独立槽位，可并行两笔。
    const zone = mode === 'zone' ? (segment ?? bayId) : 'full';
    const slot = locationSlot({ surface, screenId, zone, coverId, bay: bayId, segment });

    // 同一仍可见位置不得同时授权两位领用者（同回执的换格新旧指示除外，由 transfer 流程释放旧授权）。
    const occupiedAuthId = this.slotIndex.get(slot);
    if (occupiedAuthId) {
      const occupied = this.authorizations.get(occupiedAuthId);
      if (occupied && occupied.receiptId !== receiptId && ['active', 'directing'].includes(occupied.state)) {
        throw new DomainError('DOUBLE_AUTHORIZATION',
          `位置 ${slot} 已有有效领用授权（回执 ${occupied.receiptId}），不能同时授权给 ${receiptId}`,
          { slot, occupiedReceipt: occupied.receiptId, occupiedState: occupied.state, receiptId });
      }
    }

    const page = this._pageContent({ receiptId, assetId, bay: bayId, segment, lines, title });
    const instrId = this.nextId('page');
    const instr = this._addInstruction({
      id: instrId, source: 'service', screenId, surface, coverId, mode, zone,
      pageId: page.pageId, digest: page.digest, summary: page.pageId, lines: page.lines,
      receiptId, assetId, bay: bayId, segment, status: surface === 'paper' ? 'awaiting-optical' : 'issued',
    });

    const authId = this.nextId('auth');
    const auth = {
      id: authId, receiptId, assetId, screenId, surface, coverId, slot, bay: bayId, segment,
      instructionId: instr.id, terminal: terminal ?? null,
      state: 'directing', opticalConfirmed: false, createdAt: this.clock, releasedAt: null, releaseReason: null, operator,
    };
    this.authorizations.set(authId, auth);
    instr.authorizationId = authId;
    // 下发即预留槽位：在光学确认之前，别的回执也不能占同一可见位置。
    const existingSlotAuthId = this.slotIndex.get(slot);
    if (existingSlotAuthId) {
      const old = this.authorizations.get(existingSlotAuthId);
      if (old && old.receiptId === receiptId && old.state === 'directing') old.state = 'superseded';
    }
    this.slotIndex.set(slot, authId);
    if (terminal) receipt.terminal = terminal;

    let command = null;
    if (surface === 'screen') {
      const deviceId = this.screens.get(screenId)?.deviceId ?? this.screenDeviceId(screenId);
      command = {
        engineCommandId: this.nextId('cmd'),
        device: deviceId,
        message: {
          id: instr.id, // 用指示 id 作为设备请求 id，received/history 可直接关联
          op: 'display',
          screen: screenId,
          zone,
          mode,
          pageId: page.pageId,
          digest: page.digest,
          lines: page.lines,
          receipt: receiptId,
          asset: assetId,
          bay: bayId,
          segment,
          at: this.clock,
        },
      };
      this.commandLog.push({ id: command.engineCommandId, device: deviceId, message: command.message, logicalAt: this.clock, status: 'queued', acked: false });
    } else {
      const cover = this.covers.get(coverId);
      cover.paperInstructionIds = cover.paperInstructionIds ?? [];
      cover.paperInstructionIds.push(instr.id);
    }

    this.log('direction.issued', { instructionId: instr.id, authId, receiptId, screen: screenId, surface, slot, bay: bayId });
    return { instruction: this._instructionView(instr), authorization: { ...auth }, command };
  }

  _instructionView(i) {
    return { ...i, readbacks: [...i.readbacks] };
  }

  markCommandAck(requestId, ack) {
    // requestId 即 instruction.id / lock command id / notify id。
    const entry = this.commandLog.find((c) => c.message.id === requestId);
    if (entry) {
      entry.status = ack?.acked ? 'received' : 'ack-timeout';
      entry.ackBoot = ack?.boot ?? null;
      entry.ackAt = ack?.at ?? null;
    }
    const lock = this.lockCommands.find((c) => c.id === requestId);
    if (lock) {
      lock.acked = !!ack?.acked;
      lock.ackBoot = ack?.boot ?? null;
      lock.ackAt = ack?.at ?? null;
    }
  }

  // ---------- 临时纸质屏 / 遮旧屏 ----------

  placeCover(input) {
    const { screenId, paperNumber = 1, from = this.clock, until = null, purpose = 'cold-fallback', operator = 'counter' } = input ?? {};
    const screen = this.screens.get(screenId);
    if (!screen) throw new DomainError('UNKNOWN_SCREEN', `未知屏 ${screenId}`, { screenId });
    const allowed = this.p.temporary?.canCover;
    if (Array.isArray(allowed) && !allowed.includes(screenId)) {
      throw new DomainError('COVER_NOT_ALLOWED', `临时纸屏只能遮盖 ${allowed.join('/')}，不能用于 ${screenId}`, { screenId, allowed });
    }
    const active = [...this.covers.values()].filter((c) => c.screenId === screenId && !c.removedAt);
    if (active.length >= (this.p.cover?.one ?? 1)) {
      throw new DomainError('COVER_ALREADY_PLACED', `屏 ${screenId} 已有在用纸质临时屏 ${active[0].paperNumber}`, { coverId: active[0].id });
    }
    const id = this.nextId('cover');
    const cover = {
      id, paperNumber, screenId, from, until, purpose, operator,
      placedAt: this.clock, verified: false, verifiedAt: null, verificationKey: null,
      removedAt: null, paperInstructionIds: [],
    };
    this.covers.set(id, cover);
    this.log('cover.placed', { coverId: id, screenId, paperNumber, from, until });
    return { cover: { ...cover } };
  }

  removeCover(coverId, operator = 'counter') {
    const cover = this.covers.get(coverId);
    if (!cover) throw new DomainError('UNKNOWN_COVER', `未知纸屏 ${coverId}`);
    cover.removedAt = this.clock;
    cover.removedBy = operator;
    this.log('cover.removed', { coverId, at: this.clock });
    return { cover: { ...cover } };
  }

  _activeCoverForScreen(screenId) {
    return [...this.covers.values()].find((c) => c.screenId === screenId && !c.removedAt) ?? null;
  }

  // ---------- 换格（带完整闸门的迁移） ----------

  requestTransfer(input) {
    const { receiptId, toBay, fromBay = null, terminal = null, reason = 'relocate-for-next-picker', operator = 'counter' } = input ?? {};
    const receipt = this.receipts.get(receiptId);
    if (!receipt) throw new DomainError('UNKNOWN_RECEIPT', `未知回执 ${receiptId}`);
    const assetId = receipt.assetId;
    const asset = this.assets.get(assetId);
    const targetBay = this.bays.get(toBay);
    if (!targetBay) throw new DomainError('UNKNOWN_BAY', `未知目标格口 ${toBay}`);

    // 源格：显式传入 > 该回执当前指示格 > 托盘实物所在格。
    const latestDir = [...this.instructions].reverse().find((i) => i.receiptId === receiptId && i.bay);
    const sourceBayId = fromBay ?? latestDir?.bay ?? asset?.physicalBay ?? null;
    if (!sourceBayId || !this.bays.has(sourceBayId)) {
      throw new DomainError('SOURCE_LOCATION_UNKNOWN', '无法确定来源格口：需要最近指示或托盘实物读数', { receiptId });
    }
    if (sourceBayId === toBay) throw new DomainError('SAME_BAY', '换格目标与源格相同', { fromBay: sourceBayId, toBay });

    const id = this.nextId('tr');
    const transfer = {
      id, receiptId, assetId, fromBay: sourceBayId, toBay,
      terminal: terminal ?? receipt.terminal ?? null, reason, operator,
      status: 'planned', createdAt: this.clock, updatedAt: this.clock,
      terminalConfirmedAt: null,
      gates: {
        sourcePhysicalEvidence: false,
        targetCapable: false,
        targetDirectionConfirmed: false,
        terminalConfirmed: false,
        coverVerified: false,
        physicalMoved: false,
        sourceCleared: false,
        releaseAllowed: false,
      },
      coverRequired: this._sourceNeedsCover(sourceBayId),
      events: [{ at: this.clock, type: 'planned' }],
      instructionId: null, authId: null,
    };
    this.transfers.set(id, transfer);

    // 1) 目标格的新指示（新屏分区刷新 / 老屏整页），并下发屏控命令。
    const directed = this.direct({ receiptId, bayId: toBay, terminal: transfer.terminal, operator });
    transfer.instructionId = directed.instruction.id;
    transfer.authId = directed.authorization.id;

    // 2) 向领取方手持终端推送位置改变通知（经巡检/终端机通道；received 只代表送达）。
    const consoleDevice = this.roleDevice('inspector');
    const notifyCommand = {
      engineCommandId: this.nextId('cmd'),
      device: consoleDevice,
      message: {
        id: `notify-${id}`, op: 'terminal-notify', terminal: transfer.terminal ?? 'unknown',
        receipt: receiptId, asset: assetId, fromBay: sourceBayId, toBay, transferId: id, at: this.clock,
      },
    };
    this.commandLog.push({ id: notifyCommand.engineCommandId, device: consoleDevice, message: notifyCommand.message, logicalAt: this.clock, status: 'queued', acked: false });

    this.evaluateTransfer(transfer);
    this.log('transfer.requested', { transferId: id, receiptId, from: sourceBayId, to: toBay, coverRequired: transfer.coverRequired });
    return { transfer: this._transferView(transfer), commands: [directed.command, notifyCommand].filter(Boolean) };
  }

  _sourceNeedsCover(sourceBayId) {
    const bay = this.bays.get(sourceBayId);
    const screen = this.screens.get(bay?.screenId);
    // 老整页屏在冷天可能残留旧字；只要源屏是 full 能力或当前健康异常，就要求纸质屏遮旧。
    return screen?.capability === 'full' || screen?.health === 'cold' || screen?.health === 'frozen';
  }

  // 移动确认晚于现场参数 moveConfirmLatest 时标记（不自动放行/阻断，留柜台与对账审计）。
  _markMoveTiming(transfer, at) {
    const latest = this.p.around?.moveConfirmLatest;
    transfer.confirmationLate = latest != null && Number.isFinite(at) && at > latest;
    if (transfer.confirmationLate) {
      this.log('transfer.confirmation-late', { transferId: transfer.id, at, latest });
    }
  }

  confirmMoveReceived(input) {
    const { receiptId, terminal = null, bay = null, at = this.clock, operator = 'counter' } = input ?? {};
    const receipt = this.receipts.get(receiptId);
    if (!receipt) throw new DomainError('UNKNOWN_RECEIPT', `未知回执 ${receiptId}`);
    const transfer = [...this.transfers.values()].filter((t) => t.receiptId === receiptId)
      .sort((a, c) => c.createdAt - a.createdAt).find((t) => (!bay || t.toBay === bay));
    if (!transfer) throw new DomainError('NO_TRANSFER', `回执 ${receiptId} 没有进行中的换格`, { receiptId });
    transfer.terminalConfirmedAt = at;
    transfer.terminal = terminal ?? receipt.terminal ?? transfer.terminal;
    transfer.gates.terminalConfirmed = true;
    this._markMoveTiming(transfer, at);
    receipt.terminal = transfer.terminal;
    transfer.events.push({ at, type: 'move-received-api', terminal: transfer.terminal, bay: bay ?? transfer.toBay, operator });
    this.log('transfer.terminal-confirmed-api', { transferId: transfer.id, terminal: transfer.terminal, at });
    this.evaluateTransfer(transfer);
    return { transfer: this._transferView(transfer) };
  }

  // 根据当前观测重算换格闸门；闸门齐了才释放源格的旧授权。
  evaluateTransfer(transfer) {
    // 已完成迁移的闸门快照冻结，后续托盘读数（例如领取后空盘）不得改写当时结论。
    if (transfer.status === 'completed') return transfer;
    const g = transfer.gates;
    const srcBay = this.bays.get(transfer.fromBay);
    const dstBay = this.bays.get(transfer.toBay);
    const asset = this.assets.get(transfer.assetId);

    // 源实物证据：迁移前的源托盘历史曾独立读到该件（t=11 那样的读数），或有实际扫码。
    g.sourcePhysicalEvidence = this.trayEverContained(transfer.fromBay, transfer.assetId)
      || this._latestScanFor(transfer.assetId, transfer.fromBay) != null;

    // 目标能力：格口存在、尺寸兼容、指示没有被光学证伪。
    let targetCapable = !!dstBay;
    if (asset?.size === 'long' && dstBay && !dstBay.long) targetCapable = false;
    const targetInstr = this.instructions.find((i) => i.id === transfer.instructionId);
    g.targetDirectionConfirmed = targetInstr?.status === 'confirmed';
    g.targetCapable = targetCapable && (targetInstr ? !['readback-failed', 'stale-display'].includes(targetInstr.status) : true);

    g.terminalConfirmed = !!transfer.terminalConfirmedAt;

    const cover = this._activeCoverForScreen(srcBay?.screenId);
    g.coverVerified = transfer.coverRequired ? !!cover?.verified : true;

    // 物理迁移：目标托盘最新/历史读数含件（权重佐证）；或目标格有实际巡检扫码。
    g.physicalMoved = this.trayEverContained(transfer.toBay, transfer.assetId)
      || this._latestScanFor(transfer.assetId, transfer.toBay) != null;
    // 源清空：源托盘最新读数不含该件（空盘/他件），或源格有移出扫码。
    g.sourceCleared = !!srcBay?.physical && !srcBay.physical.tags.includes(transfer.assetId)
      || this._latestRemovalScan(transfer.assetId, transfer.fromBay) != null;

    g.releaseAllowed = g.sourcePhysicalEvidence
      && g.targetCapable && g.targetDirectionConfirmed
      && g.terminalConfirmed
      && g.coverVerified
      && g.physicalMoved
      && g.sourceCleared;

    if (g.releaseAllowed && transfer.status !== 'completed') {
      transfer.status = 'completed';
      transfer.completedAt = this.clock;
      // 释放源格上属于本回执的旧授权（历史指示记录保留不动）。
      for (const auth of this.authorizations.values()) {
        if (auth.receiptId === transfer.receiptId && auth.bay === transfer.fromBay && auth.state === 'active') {
          auth.state = 'released';
          auth.releasedAt = this.clock;
          auth.releaseReason = 'transfer-completed';
          if (this.slotIndex.get(auth.slot) === auth.id) this.slotIndex.delete(auth.slot);
        }
      }
      // 目标授权保持 active（光学确认时已激活）。
      this.outbox.push({ kind: 'transfer-completed', at: this.clock, transferId: transfer.id, receiptId: transfer.receiptId, from: transfer.fromBay, to: transfer.toBay });
      this.log('transfer.completed', { transferId: transfer.id, receiptId: transfer.receiptId, from: transfer.fromBay, to: transfer.toBay });
    } else if (transfer.status === 'planned' && (g.terminalConfirmed || g.targetDirectionConfirmed || g.physicalMoved)) {
      transfer.status = 'in-progress';
    }
    transfer.updatedAt = this.clock;
    return transfer;
  }

  _latestScanFor(assetId, bayId) {
    const scans = (this.evidence ?? []).filter((e) => e.kind === 'inspection-scan' && e.assetId === assetId && (!bayId || e.bay === bayId));
    return scans.at(-1) ?? null;
  }

  _latestRemovalScan(assetId, bayId) {
    // 巡检扫码若记录了移出语义（raw.removed / action='remove'）可作源清空证据；
    // 普通 actual 扫码只证明“扫到过”，由托盘差值承担移出证明。
    const scans = (this.evidence ?? []).filter((e) => e.kind === 'inspection-scan' && e.assetId === assetId && e.bay === bayId && (e.raw?.removed === true || e.raw?.action === 'remove'));
    return scans.at(-1) ?? null;
  }

  // 供观测到达后重算所有相关迁移（service 在 ingest 后调用）。
  reevaluateTransfers() {
    for (const t of this.transfers.values()) if (t.status !== 'cancelled') this.evaluateTransfer(t);
  }

  // 原格此刻是否可交给“新取件人”：任何针对该格的有效旧授权/未完成迁移都构成保护。
  assertBayReassignable(bayId, { receiptId = null } = {}) {
    const blockers = [];
    for (const a of this.authorizations.values()) {
      if (a.state === 'active' && a.bay === bayId && a.receiptId !== receiptId) {
        blockers.push({ code: 'ACTIVE_DIRECTION', authorizationId: a.id, receiptId: a.receiptId, instructionId: a.instructionId });
      }
    }
    for (const t of this.transfers.values()) {
      if (t.fromBay === bayId && !['completed', 'cancelled'].includes(t.status)) {
        blockers.push({ code: 'TRANSFER_NOT_COMPLETED', transferId: t.id, gates: t.gates });
      }
    }
    const bay = this.bays.get(bayId);
    if (bay?.physical && bay.physical.tags.length) {
      // 实物仍在格内且不属于新回执件 → 不能交付。
      const mine = receiptId ? this.receipts.get(receiptId)?.assetId : null;
      const foreign = bay.physical.tags.filter((t) => t !== mine);
      if (foreign.length) blockers.push({ code: 'PHYSICAL_PRESENT', tags: foreign, at: bay.physical.at });
    }
    if (blockers.length) throw new DomainError('BAY_NOT_REASSIGNABLE', `格口 ${bayId} 仍受保护或有实物，不能交给新取件人`, { bayId, blockers });
    return true;
  }

  // ---------- 离线锁具 ----------

  unlockBay(input) {
    const { bayId, receiptId = null, terminal = null, operator = 'counter' } = input ?? {};
    if (!this.bays.has(bayId)) throw new DomainError('UNKNOWN_BAY', `未知格口 ${bayId}`);
    const id = `lk-${this.nextId('cmd')}`;
    const cmd = {
      id, op: 'unlock', device: this.roleDevice('lock'), bay: bayId, receipt: receiptId,
      terminal, operator, logicalAt: this.clock, acked: false, ackBoot: null, ackAt: null,
    };
    this.lockCommands.push(cmd);
    const message = { id, op: 'unlock', bay: bayId, receipt: receiptId, terminal, operator, at: this.clock };
    this.commandLog.push({ id: `log-${id}`, device: cmd.device, message, logicalAt: this.clock, status: 'queued', acked: false });
    this.log('lock.unlock-command', { id, bay: bayId, receiptId, operator });
    return { command: { device: cmd.device, message }, lockCommand: { ...cmd } };
  }

  lockBay(input) {
    const { bayId, operator = 'counter' } = input ?? {};
    if (!this.bays.has(bayId)) throw new DomainError('UNKNOWN_BAY', `未知格口 ${bayId}`);
    const id = `lk-${this.nextId('cmd')}`;
    const message = { id, op: 'lock', bay: bayId, operator, at: this.clock };
    this.lockCommands.push({ id, op: 'lock', device: this.roleDevice('lock'), bay: bayId, logicalAt: this.clock, acked: false, ackBoot: null });
    return { command: { device: this.roleDevice('lock'), message } };
  }

  // ---------- 领取交易（同一次新取件同时保护三要素） ----------

  startPickup(input) {
    const { receiptId, operator = null } = input ?? {};
    const receipt = this.receipts.get(receiptId);
    if (!receipt) throw new DomainError('UNKNOWN_RECEIPT', `未知回执 ${receiptId}`);
    // 取该回执最新一条已光学确认的指示作为本次领取指向。
    const dirs = this.instructions
      .filter((i) => i.receiptId === receiptId && i.status === 'confirmed')
      .sort((a, c) => (c.opticalConfirmedAt ?? c.issuedAt) - (a.opticalConfirmedAt ?? a.issuedAt));
    const direction = dirs[0] ?? null;
    const terminal = input?.terminal ?? receipt.terminal ?? null;
    const session = {
      id: this.nextId('ps'), receiptId, assetId: receipt.assetId,
      terminal,
      operator: input.operator ?? (terminal ? null : 'counter'),
      bay: direction?.bay ?? null, segment: direction?.segment ?? null,
      instructionId: direction?.id ?? null,
      startedAt: this.clock, status: 'open', decision: null,
    };
    this.sessions.set(session.id, session);
    session.decision = this.evaluatePickup(session);
    this.log('pickup.intent', { sessionId: session.id, receiptId, bay: session.bay, terminal: session.terminal, operator: session.operator });
    return { session: this._sessionView(session), decision: session.decision };
  }

  evaluatePickup(session) {
    const checks = [];
    const add = (name, ok, detail = {}, blocking = true) => checks.push({ name, ok: !!ok, blocking, ...detail });
    const receipt = this.receipts.get(session.receiptId);
    const asset = this.assets.get(session.assetId);
    const instr = session.instructionId ? this.instructions.find((i) => i.id === session.instructionId) : null;

    add('receipt-known', !!receipt, { receiptId: session.receiptId });
    add('direction-confirmed-on-screen', !!instr && instr.status === 'confirmed',
      instr ? { instructionId: instr.id, status: instr.status, screen: instr.screenId, page: instr.pageId } : { reason: '没有光学确认的指示' });

    // 最新一次针对该页的光学回读若明确失败，文字当前不可确认（冷残影/冻结）。
    const latestReadback = instr?.readbacks?.at(-1);
    const textCurrentlyReadable = !(latestReadback && latestReadback.optical === false && instr.status === 'confirmed');
    add('text-currently-readable', textCurrentlyReadable, latestReadback ? { at: latestReadback.at, optical: latestReadback.optical } : {});

    // 终端身份：手持终端 id 与指示绑定一致；柜台办理则必须有操作员身份。
    const identityOk = !!(session.terminal || session.operator);
    add('terminal-identity', identityOk, { terminal: session.terminal, operator: session.operator });
    if (instr && session.terminal && instr.authorizationId) {
      const auth = this.authorizations.get(instr.authorizationId);
      if (auth?.terminal && session.terminal !== auth.terminal && session.terminal !== receipt?.terminal) {
        add('terminal-matches-direction', false, { expected: auth.terminal, got: session.terminal });
      } else add('terminal-matches-direction', true, { terminal: session.terminal });
    } else {
      add('terminal-matches-direction', true, { note: session.operator ? '柜台操作员身份办理' : '无绑定终端，仅柜台路径' });
    }

    // 槽位唯一性：该指示位置没有别的有效授权。
    const slot = instr ? locationSlot({ surface: instr.surface, screenId: instr.screenId, zone: instr.zone, coverId: instr.coverId, bay: instr.bay, segment: instr.segment }) : null;
    const slotAuthId = slot ? this.slotIndex.get(slot) : null;
    const slotAuth = slotAuthId ? this.authorizations.get(slotAuthId) : null;
    add('single-authorization-per-visible-slot', !slotAuth || slotAuth.receiptId === session.receiptId,
      slot ? { slot, occupant: slotAuth?.receiptId ?? null } : {});

    // 当前实物：会话发起前最新托盘/扫码能证明件在格（门和终端声称都不算）。
    const present = this._physicalPresentAt(session.bay, session.assetId, session.startedAt);
    add('physical-present-before-open', !!present, present ? { at: present.at, source: present.source } : { reason: '缺少会话前独立托盘/扫码在件证据' });

    // 门（仅佐证）：本次意图之后、与锁代次一致的开门事件；更早的门属于别的交易。
    const door = session.bay
      ? [...this.lockEvents].reverse().find((x) => x.kind === 'door' && x.bay === session.bay && x.at >= session.startedAt - 0.001)
      : null;
    add('door-access-corroborated', !!(door?.unlatched && door.bootConsistent),
      door ? { at: door.at, lockBoot: door.lockBoot, bootConsistent: door.bootConsistent } : {}, false);

    // 新鲜移出证据：必须发生在本次意图之后；历史扫码一律不能充当新借件已领走的凭据。
    const removal = this._freshRemovalProof(session);
    add('fresh-removal-proof', !!removal, removal ? { at: removal.at, source: removal.source, ref: removal.ref } : { reason: '缺少本次交易后的托盘减重/标签消失或巡检扫码' });
    if (!removal) {
      const stale = this._oldProofs(session);
      if (stale.length) add('no-stale-scan-as-proof', false, { staleEvidence: stale.map((e) => ({ at: e.at, kind: e.kind })) });
      else add('no-stale-scan-as-proof', true);
    } else add('no-stale-scan-as-proof', true);

    const blockingFailed = checks.filter((c) => c.blocking && !c.ok);
    return { allowed: blockingFailed.length === 0, checks, blockers: blockingFailed.map((c) => ({ code: c.name.toUpperCase().replace(/-/g, '_'), ...c })), evaluatedAt: this.clock };
  }

  // 领取前的在件证明：取 beforeAt（会话发起时刻）之前最新的独立读数。
  // 这样交易完成后出现的空盘读数不会反向推翻“开格前件确实在格”。
  _physicalPresentAt(bayId, assetId, beforeAt = this.clock) {
    if (!bayId) return null;
    const bay = this.bays.get(bayId);
    const readings = (bay?.trayReadings ?? []).filter((r) => r.at <= beforeAt + 0.001).sort((a, b) => b.at - a.at);
    const tray = readings[0] ?? null;
    if (tray) {
      if (tray.tags.includes(assetId)) return { source: 'tray', at: tray.at, weight: tray.weight, ref: tray.key };
      return null; // 会话前最新读数已不含该件
    }
    const scan = [...(this.evidence ?? [])].reverse().find((e) => e.kind === 'inspection-scan' && e.assetId === assetId && e.bay === bayId && e.at <= beforeAt + 0.001);
    if (scan) return { source: 'inspection-scan', at: scan.at, ref: scan.key };
    return null;
  }

  _freshRemovalProof(session) {
    const since = session.startedAt;
    const bay = session.bay;
    // 托盘差值：本次意图之后的托盘读数中，该件标签消失（或重量跌到空盘阈值以下且标签不含）。
    const trayReadings = this.observations
      .filter((o) => o.kind === 'tray' && o.body?.bay === bay && o.at >= since - 0.001)
      .map((o) => o.body)
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    for (const t of trayReadings) {
      if (!Array.isArray(t.tags) || !t.tags.includes(session.assetId)) {
        return { source: 'tray-absence', at: t.at ?? this.clock, ref: `tray:${bay}:${t.at}`, weight: t.weight ?? null, tags: t.tags ?? [] };
      }
    }
    // 巡检机 actual=true 且发生在本次意图之后（扫码证明件被取走/被扫到移出）。
    const scan = [...(this.evidence ?? [])].reverse().find((e) =>
      e.kind === 'inspection-scan' && e.assetId === session.assetId && (!bay || e.bay === bay) && e.at >= since - 0.001);
    if (scan) return { source: 'inspection-scan', at: scan.at, ref: scan.key };
    return null;
  }

  _oldProofs(session) {
    return (this.evidence ?? []).filter((e) => e.assetId === session.assetId && e.at < session.startedAt);
  }

  completePickup(input) {
    const { sessionId = null, receiptId = null, operator = null } = input ?? {};
    let session = sessionId ? this.sessions.get(sessionId) : null;
    if (!session && receiptId) {
      const open = [...this.sessions.values()].filter((s) => s.receiptId === receiptId && s.status === 'open').at(-1);
      session = open ?? this.startPickup({ receiptId, operator }).session;
    }
    if (!session) throw new DomainError('NO_PICKUP_SESSION', '无法定位领取会话');
    if (session.status === 'completed') return { record: this.pickupRecords.get(session.receiptId), alreadyCompleted: true };

    session.decision = this.evaluatePickup(session);
    if (!session.decision.allowed) {
      throw new DomainError('PICKUP_GATES_NOT_MET', '领取条件未全部满足，系统不能放行', {
        sessionId: session.id, blockers: session.decision.blockers, checks: session.decision.checks,
      });
    }

    const instr = session.instructionId ? this.instructions.find((i) => i.id === session.instructionId) : null;
    const removal = this._freshRemovalProof(session);
    const present = this._physicalPresentAt(session.bay, session.assetId, session.startedAt);
    const door = this.bays.get(session.bay)?.door ?? null;

    // 冻结“领取当时”的全部选择证据；此后任何新图/换格都不改写这份记录。
    const record = {
      receiptId: session.receiptId,
      assetId: session.assetId,
      terminal: session.terminal,
      operator: session.operator ?? operator ?? null,
      sessionId: session.id,
      status: 'completed',
      completedAt: this.clock,
      decidedAt: session.startedAt,
      effectiveBayAtDecision: session.bay,
      direction: this._directionSnapshot(instr),
      selection: this.selections.get(session.receiptId) ? JSON.parse(JSON.stringify(this.selections.get(session.receiptId))) : null,
      evidence: {
        present,
        removal,
        door: door ? { at: door.at, lockBoot: door.lockBoot, unlatched: door.unlatched, bootConsistent: door.bootConsistent, matchedUnlockId: door.matchedUnlockId } : null,
      },
      gateChecks: session.decision.checks.map((c) => ({ name: c.name, ok: c.ok, blocking: c.blocking })),
      immutable: true,
    };
    this.pickupRecords.set(session.receiptId, record);
    session.status = 'completed';
    session.completedAt = this.clock;

    const receipt = this.receipts.get(session.receiptId);
    if (receipt) receipt.status = 'picked-up';
    const asset = this.assets.get(session.assetId);
    if (asset) { asset.status = 'loaned'; asset.pickedUpAt = this.clock; }

    if (instr?.authorizationId) {
      const auth = this.authorizations.get(instr.authorizationId);
      if (auth && auth.state === 'active') {
        auth.state = 'consumed';
        auth.releasedAt = this.clock;
        auth.releaseReason = 'pickup-completed';
        if (this.slotIndex.get(auth.slot) === auth.id) this.slotIndex.delete(auth.slot);
      }
    }
    this.outbox.push({ kind: 'pickup-completed', at: this.clock, receiptId: session.receiptId, assetId: session.assetId, bay: session.bay, screen: record.direction?.screenId, page: record.direction?.pageId });
    this.log('pickup.completed', { receiptId: session.receiptId, assetId: session.assetId, bay: session.bay, screen: record.direction?.screenId, page: record.direction?.pageId });
    return { record: JSON.parse(JSON.stringify(record)) };
  }

  // ---------- 回看 ----------

  pickupHistory(receiptId) {
    const receipt = this.receipts.get(receiptId);
    const selection = this.selections.get(receiptId) ?? null;
    const completion = this.pickupRecords.get(receiptId) ?? null;
    const moves = [...this.transfers.values()].filter((t) => t.receiptId === receiptId).map((t) => this._transferView(t));
    const directions = this.instructions.filter((i) => i.receiptId === receiptId).map((i) => this._instructionView(i));
    const confirmations = receipt?.moveConfirmations ?? [];
    return {
      receiptId,
      receipt: receipt ? { ...receipt } : null,
      // 一笔领取当时选了哪件货、哪面屏、哪个格口（冻结快照）。
      selected: selection ? JSON.parse(JSON.stringify(selection)) : null,
      completed: completion ? JSON.parse(JSON.stringify(completion)) : null,
      moves,
      directions,
      moveConfirmations: [...confirmations],
      note: 'selected 为领取当时的不可变快照；后续换格/新图只在 moves/directions 中追加，不回写历史。',
    };
  }

  screenHistory(screenId) {
    const screen = this.screens.get(screenId);
    return {
      screen: screen ? { ...screen, readbacks: [...screen.readbacks] } : null,
      pages: this.instructions.filter((i) => i.screenId === screenId).map((i) => this._instructionView(i)),
    };
  }

  // ---------- 中心离线 / 对账 ----------

  setCenterOnline(online) {
    this.centerOnline = !!online;
    this.log('center.status', { online: this.centerOnline, at: this.clock });
    return { centerOnline: this.centerOnline, pendingOutbox: this.outbox.length };
  }

  centerExport() {
    return {
      exportedAt: this.clock,
      station: this.station?.parameters?.cabinet ? 'station-fixture' : 'custom',
      observations: this.observations.map((o) => ({ at: o.at, device: o.device, boot: o.boot, position: o.position, kind: o.kind, body: o.body })),
      selections: [...this.selections.values()],
      completions: [...this.pickupRecords.values()],
      transfers: [...this.transfers.values()].map((t) => this._transferView(t)),
      instructions: this.instructions,
      outbox: [...this.outbox],
    };
  }

  // centerSnapshot 为中心恢复后带回的它所记录的事实；缺省时用本地 center store。
  buildReconciliation(centerSnapshot = null) {
    const report = { id: this.nextId('rec'), at: this.clock, centerOnline: this.centerOnline, items: [], summary: { match: 0, stale: 0, conflict: 0, localOnly: 0 } };
    const centerPickups = centerSnapshot?.pickups ?? centerSnapshot?.records?.pickups ?? [];
    const centerByReceipt = new Map();
    for (const cp of centerPickups) {
      const key = cp.receipt ?? cp.receiptId;
      if (!centerByReceipt.has(key)) centerByReceipt.set(key, []);
      centerByReceipt.get(key).push(cp);
    }
    const receiptIds = new Set([...this.receipts.keys(), ...centerByReceipt.keys()]);
    for (const rid of receiptIds) {
      const local = this.pickupHistory(rid);
      const centers = centerByReceipt.get(rid) ?? [];
      if (!centers.length) {
        report.items.push({ receiptId: rid, status: 'local-only', reasons: ['中心无该回执记录'], local: this._localSummary(local) });
        report.summary.localOnly += 1;
        continue;
      }
      for (const cp of centers) {
        const reasons = [];
        let status = 'match';
        // 中心若仍持有旧扫码/旧声称（如 actual:false 的 t=5 上报），它只是旧事实。
        const oldClaim = local.selected && cp.bay === local.selected.bay && local.moves.some((m) => m.fromBay === cp.bay && m.status === 'completed');
        if (cp.actual === false || cp.kind === 'old-scan') reasons.push('中心记录来自未证实旧上报/历史扫码，只能当旧事实');
        // 对照“显示过的字”：中心指向的屏/页是否有本地光学确认。
        const dir = local.selected?.direction ?? local.completed?.direction ?? null;
        if (cp.screen && dir && cp.screen !== dir.screenId) {
          // 可能是换格后的新屏；检查 moves。
          const movedToOtherScreen = local.moves.some((m) => m.toBay && this.bays.get(m.toBay)?.screenId === cp.screen && m.status === 'completed');
          if (!movedToOtherScreen) { status = 'conflict'; reasons.push(`中心显示屏 ${cp.screen} 与本地当时确认屏 ${dir.screenId} 不一致`); }
          else status = 'stale'; reasons.push(`中心仍记旧屏 ${dir.screenId}，实物/指示已换至 ${cp.screen}`);
        }
        if (cp.bay && local.selected?.bay && cp.bay !== local.selected.bay) {
          const move = local.moves.find((m) => m.toBay === cp.bay || m.fromBay === cp.bay);
          if (move?.status === 'completed') { status = 'stale'; reasons.push(`中心格位 ${cp.bay} 是迁移${move.fromBay === cp.bay ? '源格（已迁出）' : '目标格'}`); }
          else if (!local.completed) { status = 'conflict'; reasons.push(`中心格位 ${cp.bay} 与本地有效格位 ${local.selected.bay} 不一致且无完成迁移`); }
        }
        if (cp.completed === true && !local.completed) {
          status = 'conflict'; reasons.push('中心认为已领取，但本地没有满足新鲜证据闸门的完成记录');
        }
        if (reasons.length && status === 'match') status = 'stale';
        report.items.push({ receiptId: rid, status, reasons, center: cp, local: this._localSummary(local) });
        report.summary[status === 'match' ? 'match' : status === 'stale' ? 'stale' : 'conflict'] += 1;
      }
    }
    // 设备侧交叉核对摘要：下发未光学确认、锁代次不一致、仅门证据等。
    report.crossChecks = this._crossChecks();
    this.reconciliations.push(report);
    this.log('reconcile', { reportId: report.id, summary: report.summary });
    return report;
  }

  _localSummary(local) {
    return {
      selected: local.selected ? { asset: local.selected.assetId, screen: local.selected.direction?.screenId ?? null, page: local.selected.direction?.pageId ?? null, bay: local.selected.bay, at: local.selected.reportedAt } : null,
      completed: local.completed ? { bay: local.completed.effectiveBayAtDecision, screen: local.completed.direction?.screenId ?? null, at: local.completed.completedAt } : null,
      moves: local.moves.map((m) => ({ from: m.fromBay, to: m.toBay, status: m.status, terminalConfirmedAt: m.terminalConfirmedAt, gates: m.gates })),
    };
  }

  _crossChecks() {
    const unconfirmedPages = this.instructions.filter((i) => i.source === 'service' && ['issued', 'sent', 'awaiting-optical', 'readback-failed', 'stale-display'].includes(i.status))
      .map((i) => ({ instructionId: i.id, screen: i.screenId, page: i.pageId, status: i.status, bay: i.bay }));
    const lockMismatches = this.lockEvents.filter((e) => e.unlatched && !e.bootConsistent).map((e) => ({ bay: e.bay, at: e.at, lockBoot: e.lockBoot, matchedUnlockId: e.matchedUnlockId }));
    const doorOnly = this.lockEvents.filter((e) => e.unlatched).length;
    return { unconfirmedPages, lockGenerationMismatches: lockMismatches, doorEvents: doorOnly, note: '门/收到确认均为弱证据；移出以托盘或巡检扫码为准。' };
  }

  _transferView(t) {
    return { ...t, gates: { ...t.gates }, events: [...t.events] };
  }

  _sessionView(s) {
    return { ...s, decision: s.decision ? { ...s.decision, checks: [...s.decision.checks], blockers: [...s.decision.blockers] } : null };
  }

  // ---------- 快照持久化 ----------

  // 面向 HTTP/控制台的状态视图：Map 展开为对象数组，便于直接消费。
  publicState() {
    return {
      version: 1,
      clock: this.clock,
      centerOnline: this.centerOnline,
      screens: [...this.screens.values()],
      areas: [...this.areas.values()],
      bays: [...this.bays.values()],
      assets: [...this.assets.values()],
      receipts: [...this.receipts.values()],
      assignments: [...this.assignments.values()],
      instructions: this.instructions,
      authorizations: [...this.authorizations.values()],
      slotIndex: Object.fromEntries(this.slotIndex),
      transfers: [...this.transfers.values()].map((t) => this._transferView(t)),
      covers: [...this.covers.values()],
      sessions: [...this.sessions.values()].map((s) => this._sessionView(s)),
      selections: [...this.selections.values()],
      pickupRecords: [...this.pickupRecords.values()],
      lockCommands: this.lockCommands,
      lockEvents: this.lockEvents.slice(-100),
      commandLog: this.commandLog.slice(-200),
      observations: this.observations.slice(-200),
      outbox: this.outbox,
      reconciliations: this.reconciliations,
      crossChecks: this._crossChecks(),
    };
  }

  snapshot() {
    const mapToArr = (m) => [...m.entries()];
    return {
      version: 1, clock: this.clock, seq: this.seq,
      observations: this.observations, obsKeys: [...this.obsKeys],
      domainEvents: this.domainEvents.slice(-1000),
      areas: mapToArr(this.areas), screens: mapToArr(this.screens), bays: mapToArr(this.bays),
      assets: mapToArr(this.assets), receipts: mapToArr(this.receipts), assignments: mapToArr(this.assignments),
      instructions: this.instructions, authorizations: mapToArr(this.authorizations), slotIndex: mapToArr(this.slotIndex),
      transfers: mapToArr(this.transfers), covers: mapToArr(this.covers), sessions: mapToArr(this.sessions),
      selections: mapToArr(this.selections), pickupRecords: mapToArr(this.pickupRecords),
      lockCommands: this.lockCommands, lockEvents: this.lockEvents, commandLog: this.commandLog,
      evidence: this.evidence ?? [], outbox: this.outbox, reconciliations: this.reconciliations,
      centerOnline: this.centerOnline,
    };
  }

  loadSnapshot(s) {
    if (!s || s.version !== 1) return false;
    this.clock = s.clock ?? 0; this.seq = s.seq ?? 0;
    this.observations = s.observations ?? []; this.obsKeys = new Set(s.obsKeys ?? []);
    this.domainEvents = s.domainEvents ?? [];
    this.areas = new Map(s.areas ?? []); this.screens = new Map(s.screens ?? []); this.bays = new Map(s.bays ?? []);
    this.assets = new Map(s.assets ?? []); this.receipts = new Map(s.receipts ?? []);
    this.assignments = new Map(s.assignments ?? []);
    this.instructions = s.instructions ?? [];
    this.authorizations = new Map(s.authorizations ?? []); this.slotIndex = new Map(s.slotIndex ?? []);
    this.transfers = new Map(s.transfers ?? []); this.covers = new Map(s.covers ?? []);
    this.sessions = new Map(s.sessions ?? []); this.selections = new Map(s.selections ?? []);
    this.pickupRecords = new Map(s.pickupRecords ?? []);
    this.lockCommands = s.lockCommands ?? []; this.lockEvents = s.lockEvents ?? [];
    this.commandLog = s.commandLog ?? []; this.evidence = s.evidence ?? [];
    this.outbox = s.outbox ?? []; this.reconciliations = s.reconciliations ?? [];
    this.centerOnline = s.centerOnline ?? true;
    return true;
  }

  // 观测到达后统一重算迁移闸门。
  afterObservation() {
    this.reevaluateTransfers();
  }
}
