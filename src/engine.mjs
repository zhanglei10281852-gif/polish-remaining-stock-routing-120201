// 抛光台联调领域引擎：事件溯源 + 区间信念 + 两面共享总厚度约束 + 安全联锁 + 转序路由。
//
// 设计要点（对应任务规约）：
// 1. ACK 只是“设备收到请求”，linkLost 后运动/去料状态保守视为未证实；
//    取料/转序必须有 stopSeen（stopProtocol.stopDrainNeeds）。
// 2. 整板厚度区间（probe）与 loss 去料事实都作用于“整个板件”，
//    stockMin 由 A/B 两面的全部去料共同消费，绝不按面重复分配余量。
// 3. probeFace / mount.datum 属于单面工装基准帧，只更新面状态，
//    不允许用换夹具/翻面后的显示零位反推整板丢料。
// 4. 回执按元组内容幂等；旧回执在转序后重达只解释原切削事实，不重复扣厚度。
// 5. 制式判定端点包含；粗件区间更宽时，边界值仍可保留交付机会；
//    精磨除厚度制式外还要求 fineBothFaces 下每面工序状态足够。

import {
  contains,
  evaluateSpec,
  feasibleDepthRange,
  fmtInterval,
  intersect,
  isFiniteNumber,
  isInterval,
  lossIntervalFromStock,
  normalizeInterval,
  safeDepthAgainstStockMin,
  shiftRemoval,
} from './interval.mjs';
import { describeEvent, parseEvent } from './events.mjs';
import { CaseFormatError, DomainError, SafetyError, TransitionError } from './errors.mjs';

function cloneInterval(value) {
  return isInterval(value) ? [value[0], value[1]] : null;
}

export class PolishSimulation {
  /**
   * @param {object} caseData 与 inputs/case.json 同构的资料对象
   */
  constructor(caseData = {}) {
    if (!caseData || typeof caseData !== 'object' || Array.isArray(caseData)) {
      throw new CaseFormatError('case 资料必须是 JSON 对象');
    }
    this.data = caseData;
    this.name = typeof caseData.name === 'string' ? caseData.name : 'custom-case';
    this.version = caseData.version ?? null;

    this.protocol = this.#normalizeProtocol(caseData.stopProtocol);
    this.plan = caseData.operation && typeof caseData.operation === 'object' ? caseData.operation : null;
    // 面目标制式：优先工件自带 faceTargets，否则取当前工序 operation.faceTargets（按面别字母）。
    this.faceTargets = (this.plan?.faceTargets && typeof this.plan.faceTargets === 'object'
      ? this.plan.faceTargets
      : caseData.faceTargets) ?? {};

    this.seq = 0;
    this.log = [];
    /** @type {Map<string, {seq:number, kind:string, duplicateCount:number, code:string|null}>} */
    this.receiptIndex = new Map();
    /** @type {Map<string, object>} */
    this.commands = new Map();
    /** @type {Map<string, {id:string, part:string, face:string}>} */
    this.mountDefs = new Map();
    /** @type {Map<string, object>} */
    this.parts = new Map();
    /** @type {object[]} */
    this.transfers = [];
    /** @type {{code:string, part?:string, message:string}[]} */
    this.warnings = [];
    this._transferSeq = 0;

    for (const [mountId, mount] of Object.entries(caseData.mounts ?? {})) {
      if (!mount || typeof mount !== 'object') {
        throw new CaseFormatError(`mounts.${mountId} 必须是对象`);
      }
      if (!caseData.parts || !caseData.parts[mount.part]) {
        throw new CaseFormatError(`mounts.${mountId} 引用了不存在的工件：${mount.part}`);
      }
      this.mountDefs.set(mountId, {
        id: mountId,
        part: String(mount.part),
        face: String(mount.face ?? 'A').toUpperCase(),
      });
    }

    for (const [partId, spec] of Object.entries(caseData.parts ?? {})) {
      this.parts.set(partId, this.#initPart(partId, spec));
    }

    this.machine = {
      status: 'idle', // idle | running | stopped
      telemetry: 'ok', // ok | lost
      activeCommandIds: [],
      lastStopSeq: null,
    };
  }

  #normalizeProtocol(protocol) {
    const value = protocol && typeof protocol === 'object' ? protocol : {};
    return {
      stopDrainNeeds: typeof value.stopDrainNeeds === 'string' ? value.stopDrainNeeds : 'stopSeen',
      safeWhileRunning: value.safeWhileRunning === undefined ? false : Boolean(value.safeWhileRunning),
    };
  }

  #initPart(id, spec) {
    if (!spec || typeof spec !== 'object') throw new CaseFormatError(`parts.${id} 必须是对象`);
    if (!isFiniteNumber(spec.stock)) throw new CaseFormatError(`parts.${id}.stock 必须是有限数`);
    if (!isFiniteNumber(spec.stockMin)) throw new CaseFormatError(`parts.${id}.stockMin 必须是有限数`);
    const band = (value, name) =>
      value === undefined || value === null ? null : normalizeInterval(value, `parts.${id}.${name}`);
    return {
      id,
      spec: {
        stock: spec.stock,
        stockMin: spec.stockMin,
        rough: band(spec.rough, 'rough'),
        fine: band(spec.fine, 'fine'),
        edge: band(spec.edge, 'edge'),
        faceTargets: spec.faceTargets && typeof spec.faceTargets === 'object' ? spec.faceTargets : null,
        fineBothFaces: spec.fineBothFaces ?? null,
      },
      thickness: {
        interval: null, // 整板 probe 区间的连续交集（plate-thickness 帧）
        confirmed: null, // 最新权威点读数（精确测头 / loss 推导 / 后站 pickup）
        confirmedSource: null,
        confirmedSeq: null,
        evidence: [],
        reconciliation: [],
      },
      ledgerLoss: 0, // 当前会话内已入账的整板累计去料（跨工装代、跨面）
      route: 'on-machine', // on-machine | transferring | at-rough | at-...
      location: 'polish-table',
      transfer: null,
      pickup: null,
      offer: null,
      faces: {},
      generations: [],
      activeGenerationId: null,
      commandIds: [],
    };
  }

  // ---------------------------------------------------------------- 基础访问

  requirePart(partId) {
    const part = this.parts.get(String(partId));
    if (!part) throw new DomainError('PART_UNKNOWN', `未知工件：${partId}；在册工件：${[...this.parts.keys()].join('、') || '无'}`);
    return part;
  }

  mountDef(mountId) {
    const def = this.mountDefs.get(String(mountId));
    if (!def) throw new DomainError('MOUNT_UNKNOWN', `未知工装：${mountId}；在册工装：${[...this.mountDefs.keys()].join('、') || '无'}`);
    return def;
  }

  faceTargetOf(part, face) {
    return part.spec.faceTargets?.[face] ?? this.faceTargets?.[face] ?? null;
  }

  faceState(partId, face) {
    const part = this.requirePart(partId);
    const f = String(face ?? 'A').toUpperCase();
    if (!part.faces[f]) {
      part.faces[f] = {
        face: f,
        target: this.faceTargetOf(part, f),
        lossTotal: 0,
        lossCount: 0,
        readings: [],
        lastReading: null,
        hasStop: false,
        state: 'pending', // pending | commanded | measured | loss-receipted | stopped | sufficient
        sufficient: false,
        sufficiencyReasons: ['该面尚无工序回执'],
      };
    }
    return part.faces[f];
  }

  /** 该工件精磨所要求的全部面（来自在册工装 + 面目标制式）。 */
  requiredFaces(part) {
    const set = new Set();
    for (const mount of this.mountDefs.values()) {
      if (mount.part === part.id) set.add(mount.face);
    }
    for (const face of Object.keys(part.spec.faceTargets ?? {})) set.add(face.toUpperCase());
    for (const face of Object.keys(this.faceTargets ?? {})) {
      // operation.faceTargets 属于当前工序；仅当工件确实有对应面工装时才计入。
      if ([...this.mountDefs.values()].some((m) => m.part === part.id && m.face === face.toUpperCase())) {
        set.add(face.toUpperCase());
      }
    }
    if (set.size === 0) set.add('A');
    return [...set].sort();
  }

  /** 懒打开/复用某工装的当前工装代（每次 mount 登记会开新一代）。 */
  ensureGeneration(partId, mountId, { datum = null, source = 'implicit', seq = this.seq } = {}) {
    const part = this.requirePart(partId);
    const def = this.mountDefs.get(String(mountId));
    const face = def?.face ?? 'A';
    let gen = part.generations.find((g) => g.mountId === mountId && g.active);
    if (!gen) {
      const sameMount = part.generations.filter((g) => g.mountId === mountId).length;
      const n = sameMount + 1;
      gen = {
        id: `${mountId}#${n}`,
        mountId: String(mountId),
        partId: part.id,
        face,
        datum: datum ?? null,
        openedSeq: seq,
        source,
        lossTotal: 0,
        active: true,
      };
      part.generations.push(gen);
      for (const other of part.generations) if (other !== gen) other.active = false;
      part.activeGenerationId = gen.id;
    } else if (datum != null) {
      gen.datum = datum;
    }
    return gen;
  }

  planningBelief(part) {
    const t = part.thickness;
    if (t.confirmed != null) {
      return { interval: [t.confirmed, t.confirmed], point: t.confirmed, basis: `confirmed:${t.confirmedSource ?? 'unknown'}` };
    }
    if (t.interval) return { interval: cloneInterval(t.interval), point: null, basis: 'probe-interval' };
    // 仅有命令回执、没有任何厚度测量：把“已 ACK 但尚无 loss 事实”的命令按最坏情况
    // （请求去料量可能已全部发生）计入保守信念；已有 loss 事实的部分在 ledgerLoss 中。
    const cmds = [...this.commands.values()].filter((c) => c.partId === part.id);
    const unresolved = cmds.filter((c) => !c.loss);
    const riskUpper = unresolved.reduce((sum, c) => sum + (isFiniteNumber(c.requested) ? c.requested : 0), 0);
    if (unresolved.length > 0) {
      return {
        interval: [part.spec.stock - part.ledgerLoss - riskUpper, part.spec.stock - part.ledgerLoss],
        point: null,
        basis: 'command-ack-conservative',
        unresolvedCommands: unresolved.map((c) => c.id),
        commandRiskUpper: riskUpper,
      };
    }
    return { interval: [part.spec.stock, part.spec.stock], point: part.spec.stock, basis: 'nominal-stock' };
  }

  // ---------------------------------------------------------------- 事件入口

  /** 回放 case.history（构造后调用）。 */
  applyHistory() {
    const tuples = Array.isArray(this.data.history) ? this.data.history : [];
    return tuples.map((tuple) => this.applyTuple(tuple));
  }

  /**
   * 应用一条事件元组。重复元组（同一回执重达）返回 duplicate 结果且不改状态。
   */
  applyTuple(tuple) {
    const event = parseEvent(tuple);
    this.seq += 1;
    const seq = this.seq;

    const prior = this.receiptIndex.get(event.key);
    if (prior) {
      prior.duplicateCount += 1;
      const result = this.#duplicateResult(event, prior, seq);
      this.log.push({
        seq,
        kind: event.kind,
        code: result.code,
        duplicate: true,
        message: result.message,
        partId: result.partId ?? null,
      });
      return result;
    }
    this.receiptIndex.set(event.key, { seq, kind: event.kind, duplicateCount: 0, code: null });

    let result;
    switch (event.kind) {
      case 'offerFine': result = this._onOfferFine(event, seq); break;
      case 'feedAck': result = this._onFeedAck(event, seq); break;
      case 'linkLost': result = this._onLinkLost(event, seq); break;
      case 'probe': result = this._onProbe(event, seq); break;
      case 'probeFace': result = this._onProbeFace(event, seq); break;
      case 'stopSeen': result = this._onStopSeen(event, seq); break;
      case 'loss': result = this._onLoss(event, seq); break;
      case 'pickup': result = this._onPickup(event, seq); break;
      case 'mount': result = this._onMount(event, seq); break;
      default:
        throw new DomainError('EVENT_UNHANDLED', `引擎未处理事件：${event.kind}`);
    }

    this.receiptIndex.get(event.key).code = result.code;
    this.log.push({
      seq,
      kind: event.kind,
      code: result.code,
      duplicate: false,
      message: result.message,
      partId: result.partId ?? null,
    });
    return result;
  }

  applyTuples(tuples) {
    return tuples.map((tuple) => this.applyTuple(tuple));
  }

  #ok(seq, event, code, message, extra = {}) {
    return {
      ok: true,
      seq,
      kind: event.kind,
      duplicate: false,
      code,
      message,
      detail: describeEvent(event),
      ...extra,
    };
  }

  #duplicateResult(event, prior, seq) {
    // 旧 loss 回执重达是本任务的关键幂等场景：带上原始切削事实解释。
    if (event.kind === 'loss') {
      const cmd = this.commands.get(event.cmdId);
      const part = cmd ? this.parts.get(cmd.partId) : this.parts.get(
        [...this.parts.values()].find((p) => p.commandIds.includes(event.cmdId))?.id,
      );
      const gen = cmd ? part?.generations.find((g) => g.id === cmd.generationId) : null;
      const message =
        `旧回执重复到达（第 ${prior.seq} 步已入账，本次为第 ${prior.duplicateCount + 1} 次重达）：` +
        `${event.cmdId} / ${event.mountId} 属于${gen ? `工装代 ${gen.id}（工件 ${part.id} 的 ${gen.face} 面）` : '原工装代'}的原始切削事实——` +
        `已发生去料 ${event.removed} u（整板厚度帧）${event.travel != null ? `，实际行程 ${event.travel} u 仅为机床轴读数` : ''}，` +
        `早已计入整板累计去料 ${part ? part.ledgerLoss : '?'} u。转序后重达只解释历史，不重新扣减可用厚度。`;
      return {
        ok: true,
        seq,
        kind: event.kind,
        duplicate: true,
        code: 'RECEIPT_DUPLICATE_LOSS',
        partId: part?.id ?? null,
        message,
        detail: describeEvent(event),
        data: {
          originalSeq: prior.seq,
          redeliveryCount: prior.duplicateCount + 1,
          commandId: event.cmdId,
          mountId: event.mountId,
          removed: event.removed,
          travel: event.travel ?? null,
          ledgerLossAfter: part?.ledgerLoss ?? null,
          generationId: gen?.id ?? null,
          face: gen?.face ?? null,
          deductedAgain: false,
        },
      };
    }
    return {
      ok: true,
      seq,
      kind: event.kind,
      duplicate: true,
      code: 'RECEIPT_DUPLICATE',
      message: `事件 ${event.kind} 与第 ${prior.seq} 步处理过的回执完全相同，按幂等处理，不重复改变状态。`,
      detail: describeEvent(event),
      data: { originalSeq: prior.seq, redeliveryCount: prior.duplicateCount + 1 },
    };
  }

  // ------------------------------------------------------------ 各事件处理

  _onOfferFine(e, seq) {
    const part = this.requirePart(e.part);
    part.offer = { ref: e.ref, seq };
    return this.#ok(seq, e, 'OFFER_FINE_RECORDED', `已登记工件 ${part.id} 的精磨工序邀约（引用 ${e.ref}）；邀约本身不释放或保留任何余量。`, {
      partId: part.id,
      data: { offer: part.offer },
    });
  }

  _onFeedAck(e, seq) {
    const def = this.mountDef(e.mountId);
    const part = this.requirePart(def.part);
    const gen = this.ensureGeneration(part.id, e.mountId, { source: 'feedAck', seq });
    let cmd = this.commands.get(e.cmdId);
    if (!cmd) {
      cmd = {
        id: e.cmdId,
        mountId: e.mountId,
        partId: part.id,
        generationId: gen.id,
        requested: e.requested,
        ackRef: e.ackRef,
        linkLost: null,
        stop: null,
        loss: null,
        openedSeq: seq,
        status: 'acknowledged',
      };
      this.commands.set(e.cmdId, cmd);
      part.commandIds.push(e.cmdId);
    } else {
      cmd.requested = e.requested;
      if (e.ackRef != null) cmd.ackRef = e.ackRef;
    }
    if (!this.machine.activeCommandIds.includes(e.cmdId)) this.machine.activeCommandIds.push(e.cmdId);
    this.machine.status = 'running';
    const face = this.faceState(part.id, gen.face);
    if (face.state === 'pending') face.state = 'commanded';
    this.refreshFace(part, gen.face);

    return this.#ok(seq, e, 'FEED_ACK_RECEIVED',
      `命令 ${e.cmdId} 已被 ${e.mountId}（${part.id}/${gen.face}面，工装代 ${gen.id}）接收，请求去料意图 ${e.requested} u。` +
      'ACK 不是完工回报；在收到 stopSeen 前，安全联锁仍视为运动未证实。', {
        partId: part.id,
        data: { command: this.commandView(cmd), generation: this.generationView(gen) },
      });
  }

  _onLinkLost(e, seq) {
    const cmd = this.commands.get(e.cmdId);
    if (!cmd) {
      throw new DomainError('COMMAND_UNKNOWN', `linkLost 引用了未见 feedAck 的命令 ${e.cmdId}，无法归因到工装代`);
    }
    cmd.linkLost = { segment: e.segment ?? null, seq };
    this.machine.telemetry = 'lost';
    const message =
      `命令 ${e.cmdId} 第 ${e.segment ?? '?'} 段进给回报丢失：网关只证明请求曾被接收，最后一段实际去料可能已经发生但无回报；` +
      '不得按“加工暂停=余量原样保留”处理，下一刀必须计入仍可能已磨去的厚度。';
    this.warnings.push({ code: 'REPORT_GAP', part: cmd.partId, commandId: e.cmdId, message });
    return this.#ok(seq, e, 'LINK_LOST_REPORT_GAP', message, {
      partId: cmd.partId,
      data: { command: this.commandView(cmd) },
    });
  }

  _onProbe(e, seq) {
    const part = this.requirePart(e.part);
    const evidence = {
      seq,
      source: e.probeId,
      kind: 'probe',
      frame: e.frame,
      face: 'WHOLE',
      interval: cloneInterval(e.interval),
      install: e.install ?? null,
      unit: 'u',
    };
    part.thickness.evidence.push(evidence);
    part.thickness.interval = intersect(part.thickness.interval ?? e.interval, e.interval) ?? e.interval;

    let confirmedNow = false;
    if (e.interval[0] === e.interval[1]) {
      this.applyConfirmation(part, e.interval[0], e.probeId, seq, 'exact-probe');
      confirmedNow = true;
    }

    const lossRange = lossIntervalFromStock(part.spec.stock, e.interval);
    const marginRange = [e.interval[0] - part.spec.stockMin, e.interval[1] - part.spec.stockMin];
    const message =
      `测头 ${e.probeId} 给出 ${part.id} 的整板厚度区间 ${fmtInterval(e.interval)} u（整板帧，两面共用）：` +
      `相对 stock ${part.spec.stock} 的已去料可能区间为 ${fmtInterval(lossRange)} u；` +
      `相对 stockMin ${part.spec.stockMin} 的剩余总余量为 ${fmtInterval(marginRange)} u（A/B 面共同消费）。` +
      (e.install != null ? ` 探头安装基准 ${e.install} u 仅为安装溯源，不改变厚度读数。` : '') +
      (confirmedNow ? ' 该区间为点读数，已作为当前确认厚度。' : ' 区间端点包含，可用于收窄可能余量。');

    return this.#ok(seq, e, 'PROBE_THICKNESS_RECORDED', message, {
      partId: part.id,
      data: {
        probeId: e.probeId,
        thicknessInterval: cloneInterval(part.thickness.interval),
        rawInterval: cloneInterval(e.interval),
        confirmed: part.thickness.confirmed,
        lossInterval: lossRange,
        sharedMarginInterval: marginRange,
      },
    });
  }

  _onProbeFace(e, seq) {
    const part = this.requirePart(e.part);
    const def = this.mountDef(e.mountId);
    if (def.part !== part.id) {
      throw new DomainError('MOUNT_PART_MISMATCH',
        `面测头事件称工件 ${part.id}，但工装 ${e.mountId} 登记属于 ${def.part}`);
    }
    if (def.face !== e.face) {
      throw new DomainError('FACE_MOUNT_MISMATCH',
        `面测头事件称 ${e.face} 面，但工装 ${e.mountId} 登记面别为 ${def.face}；报数面别必须与装夹一致`);
    }
    const gen = this.ensureGeneration(part.id, e.mountId, { datum: e.install ?? null, source: 'probeFace', seq });
    const face = this.faceState(part.id, e.face);
    const reading = {
      seq,
      frame: 'face-local',
      interval: cloneInterval(e.interval),
      install: e.install ?? null,
      datum: gen.datum,
      mountId: e.mountId,
      generationId: gen.id,
      unit: 'u',
    };
    face.readings.push(reading);
    face.lastReading = reading;
    if (face.state === 'pending' || face.state === 'commanded') face.state = 'measured';
    this.refreshFace(part, e.face);

    const message =
      `面测头在工装代 ${gen.id}（${part.id}/${e.face}）报出面内读数 ${fmtInterval(e.interval)} u，` +
      `基准为该代安装标记 ${gen.datum ?? '未提供'}。该读数属于单面工装基准帧，只用于 ${e.face} 面工序状态判定；` +
      '换夹具/翻面后的显示零位不是整板厚度，不能据此推断材料丢了多少，也不扣减两面共享的总余量。';

    return this.#ok(seq, e, 'FACE_READING_RECORDED', message, {
      partId: part.id,
      data: {
        face: e.face,
        generation: this.generationView(gen),
        reading,
        faceState: this.faceView(face),
        thicknessIntervalUnchanged: cloneInterval(part.thickness.interval),
        ledgerLossUnchanged: part.ledgerLoss,
      },
    });
  }

  _onStopSeen(e, seq) {
    const cmd = this.commands.get(e.cmdId);
    if (!cmd) {
      throw new DomainError('COMMAND_UNKNOWN', `stopSeen 引用了未见 feedAck 的命令 ${e.cmdId}`);
    }
    if (cmd.mountId !== e.mountId) {
      throw new DomainError('STOP_MOUNT_MISMATCH',
        `stopSeen 命令 ${e.cmdId} 属于工装 ${cmd.mountId}，事件却报 ${e.mountId}`);
    }
    cmd.stop = { position: e.travelPos ?? null, seq };
    cmd.status = cmd.loss ? 'closed' : 'stopped';
    const idx = this.machine.activeCommandIds.indexOf(e.cmdId);
    if (idx >= 0) this.machine.activeCommandIds.splice(idx, 1);
    if (this.machine.activeCommandIds.length === 0) {
      this.machine.status = 'stopped';
      this.machine.lastStopSeq = seq;
    }
    const part = this.requirePart(cmd.partId);
    const gen = part.generations.find((g) => g.id === cmd.generationId);
    if (gen) this.refreshFace(part, gen.face);
    const safety = this.motionSafety(part.id);

    return this.#ok(seq, e, 'STOP_SEEN_RECORDED',
      `收到 stopSeen：命令 ${e.cmdId} 在 ${e.mountId} 实测停稳${e.travelPos != null ? `（行程位置 ${e.travelPos} u，机床帧）` : ''}。` +
      `工件 ${part.id} 的取料/转序联锁${safety.safe ? '已满足（该工件无未停稳命令）' : '仍未满足'}。`, {
        partId: part.id,
        data: { command: this.commandView(cmd), motionSafety: safety },
      });
  }

  _onLoss(e, seq) {
    const cmd = this.commands.get(e.cmdId);
    if (!cmd) {
      throw new DomainError('COMMAND_UNKNOWN', `loss 回执引用了未知命令 ${e.cmdId}`);
    }
    if (cmd.mountId !== e.mountId) {
      throw new DomainError('LOSS_MOUNT_MISMATCH',
        `loss 命令 ${e.cmdId} 属于工装 ${cmd.mountId}，回执却报 ${e.mountId}`);
    }
    if (cmd.loss && (cmd.loss.removed !== e.removed || cmd.loss.travel !== (e.travel ?? null))) {
      throw new DomainError('LOSS_CONFLICT',
        `命令 ${e.cmdId} 已有去料事实 ${cmd.loss.removed} u，新回执为 ${e.removed} u；同一命令的切削事实冲突，需现场核查而非重复记账`);
    }

    const part = this.requirePart(cmd.partId);
    const gen = part.generations.find((g) => g.id === cmd.generationId) ??
      this.ensureGeneration(part.id, e.mountId, { source: 'loss', seq });
    const face = this.faceState(part.id, gen.face);

    // 关键记账：去料作用于整个板件的总厚度台账，跨面共享 stockMin。
    part.ledgerLoss += e.removed;
    gen.lossTotal += e.removed;
    face.lossTotal += e.removed;
    face.lossCount += 1;
    face.state = cmd.stop ? 'sufficient-pending-refresh' : 'loss-receipted';

    const derivedThickness = part.spec.stock - part.ledgerLoss;
    part.thickness.evidence.push({
      seq,
      kind: 'loss-derived',
      source: `loss:${e.cmdId}`,
      commandId: e.cmdId,
      value: derivedThickness,
      removed: e.removed,
      travel: e.travel ?? null,
      frame: 'plate-thickness',
      unit: 'u',
    });
    if (part.thickness.confirmed == null) {
      this.applyConfirmation(part, derivedThickness, `loss:${e.cmdId}`, seq, 'loss-derived');
    } else if (part.thickness.confirmed !== derivedThickness) {
      part.thickness.reconciliation.push({
        seq,
        kind: 'loss-vs-confirmed',
        confirmed: part.thickness.confirmed,
        derived: derivedThickness,
        delta: derivedThickness - part.thickness.confirmed,
      });
      this.warnings.push({
        code: 'LOSS_RECONCILIATION',
        part: part.id,
        commandId: e.cmdId,
        message: `loss 累计去料 ${part.ledgerLoss} u 推导厚度 ${derivedThickness} u，与当前确认厚度 ${part.thickness.confirmed} u 不一致，保留差异供现场核查。`,
      });
    }

    cmd.loss = { removed: e.removed, travel: e.travel ?? null, seq, key: e.key };
    cmd.status = cmd.stop ? 'closed' : 'loss-receipted';
    this.refreshFace(part, gen.face);

    const message =
      `原始切削事实入账：命令 ${e.cmdId}（${e.mountId}→工装代 ${gen.id}→${part.id}/${gen.face}面）去料 ${e.removed} u；` +
      `行程读数 ${e.travel ?? '—'} u 属机床轴帧，不重复扣厚度。` +
      `${part.id} 整板累计去料 ${part.ledgerLoss} u（A/B 两面共同消费 stockMin=${part.spec.stockMin}），推导厚度 ${derivedThickness} u。` +
      `该回执幂等键已登记，重达不会再次扣减。`;

    return this.#ok(seq, e, 'LOSS_APPLIED', message, {
      partId: part.id,
      data: {
        command: this.commandView(cmd),
        generationId: gen.id,
        face: gen.face,
        removed: e.removed,
        travel: e.travel ?? null,
        ledgerLoss: part.ledgerLoss,
        derivedThickness,
        thicknessConfirmed: part.thickness.confirmed,
        faceState: this.faceView(face),
      },
    });
  }

  _onPickup(e, seq) {
    const part = this.requirePart(e.part);
    part.pickup = { route: e.route, thickness: e.thickness, seq };
    part.route = e.route === 'rough' ? 'at-rough' : `at-${e.route}`;
    part.location = `${e.route}-station`;

    if (part.transfer && part.transfer.status === 'transferred') {
      part.transfer.status = 'received';
      part.transfer.pickupSeq = seq;
      part.transfer.pickupThickness = e.thickness;
      part.transfer.receivedAt = seq;
    }
    this.applyConfirmation(part, e.thickness, `pickup:${e.route}`, seq, 'pickup');

    const routing = this.checkRouting(part.id);
    const motionSafety = this.motionSafety(part.id);
    if (!motionSafety.safe) {
      this.warnings.push({
        code: 'PICKUP_WITHOUT_STOP_SEEN',
        part: part.id,
        message: `后站 pickup 已实接 ${part.id}，但该工件仍有命令缺少 stopSeen（${motionSafety.blockingCommands
          .map((c) => c.id)
          .join('、')}）；回执作为实物事实入账，同时登记安全违例，需现场核查机器状态。`,
      });
    }
    const routeText = routing.recommendedRoute === 'fine'
      ? `仍允许精磨（${routing.reasons.join('；')}）`
      : routing.recommendedRoute === 'rough'
        ? `精磨不成立，但达到较宽粗件制式，保留粗件交付机会（${routing.reasons.join('；')}）`
        : `制式判定为暂不能交付：${routing.reasons.join('；')}`;
    const safetyText = motionSafety.safe ? '交接时 stopSeen 联锁齐备。' : '注意：本次取料缺少 stopSeen 安全前提，已登记安全告警。';
    const message =
      `后站 ${e.route} 工位办理取料：${part.id} 现场确认厚度 ${e.thickness} u，实物流转完成。${routeText}。${safetyText}`;

    return this.#ok(seq, e, 'PICKUP_RECORDED', message, {
      partId: part.id,
      data: {
        pickup: part.pickup,
        transfer: part.transfer ? this.transferView(part.transfer) : null,
        routing,
        motionSafety,
      },
    });
  }

  _onMount(e, seq) {
    const part = this.requirePart(e.part);
    const def = this.mountDef(e.mountId);
    if (def.part !== part.id) {
      throw new DomainError('MOUNT_PART_MISMATCH',
        `mount 事件将 ${part.id} 登记到 ${e.mountId}，但该工装属于 ${def.part}`);
    }
    const previousId = part.activeGenerationId;
    const gen = this.ensureGeneration(part.id, e.mountId, { datum: e.datum ?? null, source: 'mount-event', seq });
    part.activeGenerationId = gen.id;
    const message =
      `换夹具/翻面登记完成：${part.id} 现处于工装代 ${gen.id}（${e.mountId}，${gen.face} 面，安装标记基准 ${gen.datum ?? '未提供'}）。` +
      `新代显示零位是新参考帧；旧代 ${previousId ?? '无'} 的去料仍按整板台账保留，不能用新零位推断材料丢了多少。`;
    return this.#ok(seq, e, 'MOUNT_GENERATION_OPENED', message, {
      partId: part.id,
      data: { generation: this.generationView(gen), previousGenerationId: previousId },
    });
  }

  /** 写入最新权威厚度点，并记录与既有读数的差异（不抹历史）。 */
  applyConfirmation(part, value, source, seq, kind) {
    const t = part.thickness;
    const previous = t.confirmed;
    t.evidence.push({ seq, kind, source, value, frame: 'plate-thickness', unit: 'u' });
    if (previous != null && previous !== value) {
      t.reconciliation.push({ seq, kind: 'point-change', source, previous, next: value, delta: value - previous });
      this.warnings.push({
        code: 'THICKNESS_RECONCILIATION',
        part: part.id,
        message: `${source} 确认厚度 ${value} u 取代此前 operative 读数 ${previous} u（差 ${value - previous} u）；历史证据保留，制式判定以最新现场确认准。`,
      });
    }
    if (t.interval && !contains(t.interval, value)) {
      t.reconciliation.push({ seq, kind: 'outside-interval', source, value, interval: cloneInterval(t.interval) });
      this.warnings.push({
        code: 'CONFIRMATION_OUTSIDE_INTERVAL',
        part: part.id,
        message: `现场/精确确认值 ${value} u 落在既有整板区间 ${fmtInterval(t.interval)} 之外，按确认值办理并保留区间差异。`,
      });
    }
    t.confirmed = value;
    t.confirmedSource = source;
    t.confirmedSeq = seq;
  }

  refreshFace(part, faceName) {
    const fs = this.faceState(part.id, faceName);
    const genIds = new Set(part.generations.filter((g) => g.face === faceName).map((g) => g.id));
    fs.hasStop = [...this.commands.values()].some(
      (c) => c.partId === part.id && genIds.has(c.generationId) && c.stop,
    );
    const reasons = [];
    if (fs.lossCount === 0) reasons.push('该面尚无 loss 去料回执');
    if (fs.target && !contains(fs.target, fs.lossTotal)) {
      reasons.push(`该面累计去料 ${fs.lossTotal} u 未落在面目标制式 ${fmtInterval(fs.target)} 内`);
    }
    if (!fs.hasStop) reasons.push('该面相关命令未见 stopSeen 停稳回执');
    fs.sufficiencyReasons = reasons;
    fs.sufficient = reasons.length === 0;
    if (fs.sufficient) fs.state = 'sufficient';
    return fs;
  }

  // ---------------------------------------------------------------- 安全联锁

  /** 某工件当前是否满足“可被另一方取走”的安全条件。 */
  motionSafety(partId) {
    const part = this.requirePart(partId);
    const cmds = [...this.commands.values()].filter((c) => c.partId === part.id);
    const blocking = cmds.filter((c) => !c.stop).map((c) => this.commandView(c));
    const needs = this.protocol.stopDrainNeeds || 'stopSeen';
    const safe = needs === 'stopSeen' ? blocking.length === 0 : false;
    return {
      safe,
      requiredReceipt: needs,
      safeWhileRunning: this.protocol.safeWhileRunning,
      checkedAtSeq: this.seq,
      commands: cmds.map((c) => this.commandView(c)),
      blockingCommands: blocking,
      message: safe
        ? `工件 ${part.id} 的全部在册命令均有 stopSeen，机器实测停稳，可以交接。`
        : `工件 ${part.id} 有 ${blocking.length} 条命令缺少 stopSeen（${blocking.map((c) => c.id).join('、')}）；按协议不得在运动未证实期间取料。`,
    };
  }

  /** 操作者申请把工件转入粗件工位（开具转序回执；安全联锁不满足则抛 SafetyError）。 */
  transferToRough(partId, options = {}) {
    const part = this.requirePart(partId);
    if (part.pickup) {
      throw new TransitionError('PART_ALREADY_RECEIVED',
        `工件 ${part.id} 已由 ${part.pickup.route} 工位实接（确认厚度 ${part.pickup.thickness} u），不能再次转序。`,
        { pickup: part.pickup });
    }
    const safety = this.motionSafety(partId);
    if (!safety.safe) {
      throw new SafetyError('STOP_SEEN_REQUIRED',
        `转序联锁阻止：${safety.message} 请先取得 stopSeen 停稳回执（或申请补测后按新流程办理）。`,
        { safety });
    }
    if (part.transfer && part.transfer.status === 'transferred') {
      return {
        ok: true,
        reused: true,
        code: 'TRANSFER_ALREADY_OPEN',
        message: `工件 ${part.id} 的转序单 ${part.transfer.id} 已在途，不重复开具。`,
        partId: part.id,
        transfer: this.transferView(part.transfer),
      };
    }
    this._transferSeq += 1;
    const id = options.id ?? `TR-${part.id}-${String(this._transferSeq).padStart(3, '0')}`;
    const record = {
      id,
      partId: part.id,
      from: options.from ?? 'polish-table',
      to: options.to ?? 'rough-station',
      route: options.route ?? 'rough',
      createdAtSeq: this.seq,
      commandIds: safety.commands.map((c) => c.id),
      stopReceipts: safety.commands.filter((c) => c.stop).map((c) => ({ commandId: c.id, position: c.stop?.position ?? null })),
      status: 'transferred',
      pickupSeq: null,
      pickupThickness: null,
    };
    part.transfer = record;
    part.route = 'transferring';
    part.location = 'rough-bound';
    this.transfers.push(record);
    return {
      ok: true,
      code: 'TRANSFER_ISSUED',
      message: `转序回执 ${id}：${part.id} 由抛光台转往粗件工位；stopSeen 已齐备（${record.stopReceipts.map((r) => `${r.commandId}@${r.position ?? '?'}`).join('，') || '无命令'}），交接安全。`,
      partId: part.id,
      transfer: this.transferView(record),
      safety,
    };
  }

  // ---------------------------------------------------------------- 决策

  /** 下一刀切深的安全/制式评估（不改变状态）。 */
  planCut(partId, input = {}) {
    const part = this.requirePart(partId);
    const depth = Number(input.depth);
    if (!isFiniteNumber(depth) || depth < 0) {
      throw new DomainError('BAD_DEPTH', `切深必须是非负有限数：${input.depth}`);
    }
    const belief = this.planningBelief(part);
    const predicted = shiftRemoval(belief.interval, depth);
    const maxSafeDepth = safeDepthAgainstStockMin(belief.interval[0], part.spec.stockMin);

    const stockMinCheck = {
      floor: part.spec.stockMin,
      worstFinalThickness: predicted[0],
      bestFinalThickness: predicted[1],
      marginAtWorst: predicted[0] - part.spec.stockMin,
      safe: predicted[0] >= part.spec.stockMin,
      maxSafeDepth,
    };

    const gradeChecks = {};
    for (const grade of ['rough', 'fine', 'edge']) {
      const spec = part.spec[grade];
      if (!spec) {
        gradeChecks[grade] = { offered: false };
        continue;
      }
      const evaluation = evaluateSpec(predicted, spec);
      gradeChecks[grade] = {
        offered: true,
        spec: cloneInterval(spec),
        predictedInterval: predicted,
        evaluation,
        feasibleDepthRange: feasibleDepthRange(belief.interval, spec),
      };
    }

    let face = input.face ? String(input.face).toUpperCase() : null;
    let mountId = input.mountId ?? part.activeGenerationId?.split('#')[0] ?? null;
    if (!face && mountId && this.mountDefs.has(mountId)) face = this.mountDef(mountId).face;
    const target = face ? this.faceTargetOf(part, face) : null;

    const allowed = stockMinCheck.safe && depth <= Math.max(0, maxSafeDepth);
    const codes = [];
    if (!stockMinCheck.safe) codes.push('CUT_WOULD_VIOLATE_STOCKMIN');
    if (gradeChecks.fine?.offered && gradeChecks.fine.evaluation.status === 'below') {
      codes.push('CUT_EXITS_FINE_BAND');
    }
    if (allowed) codes.push('CUT_WITHIN_SHARED_STOCKMIN');

    const advice = [];
    advice.push(
      `当前厚度信念 ${fmtInterval(belief.interval)} u（依据 ${belief.basis}）；` +
      `切 ${depth} u 后整板厚度区间预测为 ${fmtInterval(predicted)} u。`,
    );
    advice.push(
      `两面共享 stockMin=${part.spec.stockMin}：最坏情况下切后最薄 ${stockMinCheck.worstFinalThickness} u，` +
      `${stockMinCheck.safe ? '仍在底线之上（最坏余量 ' + stockMinCheck.marginAtWorst + ' u）' : '已低于底线，会把板磨薄'}；` +
      `保守最大安全切深为 ${maxSafeDepth} u（信念下限减 stockMin）。`,
    );
    if (target && face) {
      advice.push(`当前${face}面目标制式 ${fmtInterval(target)} u（面去料带）；该面累计已去料 ${part.faces[face]?.lossTotal ?? 0} u。`);
    }
    if (gradeChecks.rough?.feasibleDepthRange) {
      advice.push(`保证落入粗件制式 ${fmtInterval(part.spec.rough)} 的切深范围：${depthRangeText(gradeChecks.rough.feasibleDepthRange)}。`);
    }
    if (gradeChecks.fine?.feasibleDepthRange) {
      advice.push(`保证落入精磨制式 ${fmtInterval(part.spec.fine)} 的切深范围：${depthRangeText(gradeChecks.fine.feasibleDepthRange)}。`);
    }

    return {
      ok: true,
      partId: part.id,
      depth,
      message: `切深 ${depth} u 评估：预测切后厚度 ${fmtInterval(predicted)} u；${
        stockMinCheck.safe
          ? `最坏值 ${stockMinCheck.worstFinalThickness} u 仍 ≥ stockMin=${part.spec.stockMin}`
          : `最坏值 ${stockMinCheck.worstFinalThickness} u 已低于 stockMin=${part.spec.stockMin}，禁止按此刀重复原计划`
      }；决策码：${codes.join('、') || 'CUT_WITHIN_SHARED_STOCKMIN'}。`,
      basis: belief,
      predictedInterval: predicted,
      stockMinCheck,
      gradeChecks,
      face: face ?? null,
      mountId,
      faceTarget: target ? cloneInterval(target) : null,
      allowed,
      codes,
      advice,
    };
  }

  /** 针对当前 active 工装所在面，给出结合面目标带与各制式的推荐切深区间。 */
  recommendNextCut(partId, mountId = null) {
    const part = this.requirePart(partId);
    const activeMount = mountId ?? (part.activeGenerationId?.split('#')[0] ?? null);
    const def = activeMount && this.mountDefs.has(activeMount) ? this.mountDef(activeMount) : null;
    const face = def?.face ?? this.requiredFaces(part)[0];
    const belief = this.planningBelief(part);
    const target = this.faceTargetOf(part, face);

    const gradeRanges = {};
    for (const grade of ['rough', 'fine', 'edge']) {
      const spec = part.spec[grade];
      if (!spec) continue;
      const guaranteed = feasibleDepthRange(belief.interval, spec);
      let intersectTarget = null;
      if (guaranteed && target) intersectTarget = intersect(guaranteed, target);
      gradeRanges[grade] = { spec: cloneInterval(spec), guaranteedDepth: guaranteed, withinFaceTarget: intersectTarget };
    }
    const maxSafe = safeDepthAgainstStockMin(belief.interval[0], part.spec.stockMin);
    return {
      partId: part.id,
      mountId: activeMount,
      face,
      faceTarget: target ? cloneInterval(target) : null,
      faceLossTotal: part.faces[face]?.lossTotal ?? 0,
      belief,
      maxSafeDepthAgainstStockMin: maxSafe,
      gradeRanges,
      message: this.#recommendMessage(part, face, belief, target, maxSafe, gradeRanges),
    };
  }

  #recommendMessage(part, face, belief, target, maxSafe, gradeRanges) {
    const parts = [
      `工件 ${part.id} 当前厚度信念 ${fmtInterval(belief.interval)} u（${belief.basis}），${face} 面在当前工装代办理。`,
      `受两面共享 stockMin=${part.spec.stockMin} 约束，保守切深上限 ${maxSafe} u。`,
    ];
    if (target) parts.push(`${face} 面目标去料带 ${fmtInterval(target)} u。`);
    if (gradeRanges.fine) {
      parts.push(`若要保留精磨 ${fmtInterval(gradeRanges.fine.spec)}，保证落入制式的切深为 ${depthRangeText(gradeRanges.fine.guaranteedDepth)}` +
        (gradeRanges.fine.withinFaceTarget ? `，与面目标带交集为 ${depthRangeText(gradeRanges.fine.withinFaceTarget)}` : '') + '。');
    }
    if (gradeRanges.rough) {
      parts.push(`粗件 ${fmtInterval(gradeRanges.rough.spec)} 的保证切深为 ${depthRangeText(gradeRanges.rough.guaranteedDepth)}` +
        (gradeRanges.rough.withinFaceTarget ? `，与面目标带交集为 ${depthRangeText(gradeRanges.rough.withinFaceTarget)}` : '') + '。');
    }
    return parts.join('');
  }

  /** 出料/下一站办理时的制式与精磨资格判定（端点包含；精磨另查每面工序状态）。 */
  checkRouting(partId) {
    const part = this.requirePart(partId);
    for (const face of this.requiredFaces(part)) this.refreshFace(part, face);

    const t = part.thickness;
    // 有现场/精确点确认时按点值做制式判定（可给出边界信息）；否则用融合区间。
    const thicknessForEval = t.confirmed != null
      ? t.confirmed
      : (t.interval ?? [part.spec.stock, part.spec.stock]);
    const thicknessDisplay = t.confirmed != null
      ? [t.confirmed, t.confirmed]
      : (t.interval ?? [part.spec.stock, part.spec.stock]);

    const grades = {};
    for (const grade of ['rough', 'fine', 'edge']) {
      const spec = part.spec[grade];
      if (!spec) {
        grades[grade] = { offered: false };
        continue;
      }
      grades[grade] = { offered: true, spec: cloneInterval(spec), evaluation: evaluateSpec(thicknessForEval, spec) };
    }

    const policy = part.spec.fineBothFaces ?? this.plan?.fineBothFaces ?? false;
    const required = this.requiredFaces(part);
    const faceRows = required.map((face) => {
      const fs = this.faceState(part.id, face);
      return {
        face,
        sufficient: fs.sufficient,
        state: fs.state,
        lossTotal: fs.lossTotal,
        target: fs.target ? cloneInterval(fs.target) : null,
        hasStop: fs.hasStop,
        reasons: fs.sufficiencyReasons,
      };
    });
    const faceGate = {
      required: Boolean(policy && part.spec.fine),
      pass: !policy || !part.spec.fine || faceRows.every((r) => r.sufficient),
      policy: Boolean(policy),
      faces: faceRows,
    };

    const fineThicknessOk = grades.fine?.offered && grades.fine.evaluation.match === true;
    const roughOk = grades.rough?.offered && grades.rough.evaluation.match === true;
    const fineEligible = Boolean(fineThicknessOk && faceGate.pass);

    const reasons = [];
    const thicknessText = t.confirmed != null ? String(t.confirmed) : fmtInterval(thicknessDisplay);
    if (grades.fine?.offered && !fineThicknessOk) {
      const ev = grades.fine.evaluation;
      reasons.push(`确认厚度 ${thicknessText} u ${ev.status === 'below' ? '低于' : ev.status === 'above' ? '高于' : '不能保证落入'}精磨制式 ${fmtInterval(grades.fine.spec)}`);
    }
    if (grades.fine?.offered && policy && !faceGate.pass) {
      const pending = faceRows.filter((r) => !r.sufficient).map((r) => `${r.face}面（${r.reasons.join('；')}）`);
      reasons.push(`精磨要求每面工序状态足够，未满足：${pending.join('；')}`);
    }
    if (roughOk) {
      const ev = grades.rough.evaluation;
      reasons.push(`厚度 ${thicknessText} u 落在粗件制式 ${fmtInterval(grades.rough.spec)} 内${ev.boundary ? `（恰好${ev.side === 'lower' ? '下限' : '上限'}边界，端点包含）` : ''}`);
    } else if (grades.rough?.offered) {
      reasons.push(`厚度 ${thicknessText} u 不在粗件制式 ${fmtInterval(grades.rough.spec)} 内`);
    }
    if (t.confirmed != null && t.confirmed === part.spec.stockMin) {
      reasons.push(`确认厚度恰为总厚度底线 stockMin=${part.spec.stockMin}（端点包含，未破底线）`);
    }

    let recommendedRoute = 'hold';
    if (fineEligible) recommendedRoute = 'fine';
    else if (roughOk) recommendedRoute = 'rough';

    return {
      ok: true,
      partId: part.id,
      thickness: {
        confirmed: t.confirmed,
        confirmedSource: t.confirmedSource,
        interval: cloneInterval(t.interval),
        used: t.confirmed != null ? t.confirmed : thicknessDisplay,
        basis: t.confirmed != null ? `confirmed:${t.confirmedSource}` : t.interval ? 'probe-interval' : 'nominal-stock',
      },
      stockMin: part.spec.stockMin,
      grades,
      faceGate,
      eligible: { fine: fineEligible, rough: roughOk },
      recommendedRoute,
      reasons,
      checkedAtSeq: this.seq,
    };
  }

  /** 事故诊断：把 history 后的不确定状态、盲目重切风险、共享余量一次性算清。 */
  diagnose(partId = null) {
    const ids = partId ? [String(partId)] : [...this.parts.keys()];
    return {
      name: this.name,
      seq: this.seq,
      protocol: this.protocol,
      plan: this.plan ? JSON.parse(JSON.stringify(this.plan)) : null,
      parts: ids.map((id) => this.diagnosePart(id)),
    };
  }

  diagnosePart(id) {
    const part = this.requirePart(id);
    const belief = this.planningBelief(part);
    const lossInterval = part.thickness.interval
      ? lossIntervalFromStock(part.spec.stock, part.thickness.interval)
      : (part.ledgerLoss ? [part.ledgerLoss, part.ledgerLoss] : null);
    const sharedMargin = part.thickness.interval
      ? [part.thickness.interval[0] - part.spec.stockMin, part.thickness.interval[1] - part.spec.stockMin]
      : (part.thickness.confirmed != null ? [part.thickness.confirmed - part.spec.stockMin, part.thickness.confirmed - part.spec.stockMin] : null);
    const safety = this.motionSafety(id);
    const routing = this.checkRouting(id);
    let incidentCut = null;
    if (this.plan) {
      const depths = [
        { label: 'attempted（原计划一刀）', depth: this.plan.attempted },
        { label: 'retry（建议补刀量）', depth: this.plan.retry },
      ].filter((x) => isFiniteNumber(x.depth));
      incidentCut = depths.map(({ label, depth }) => {
        const decision = this.planCut(id, { depth });
        return {
          label,
          depth,
          stockMinSafe: decision.stockMinCheck.safe,
          worstFinalThickness: decision.stockMinCheck.worstFinalThickness,
          maxSafeDepth: decision.stockMinCheck.maxSafeDepth,
          allowed: decision.allowed,
          codes: decision.codes,
        };
      });
    }
    return {
      id,
      spec: JSON.parse(JSON.stringify(part.spec)),
      thickness: {
        interval: cloneInterval(part.thickness.interval),
        confirmed: part.thickness.confirmed,
        confirmedSource: part.thickness.confirmedSource,
        belief,
      },
      lossIntervalVsStock: lossInterval,
      sharedMarginToStockMin: sharedMargin,
      ledgerLoss: part.ledgerLoss,
      activeGenerationId: part.activeGenerationId,
      route: part.route,
      location: part.location,
      transfer: part.transfer ? this.transferView(part.transfer) : null,
      pickup: part.pickup,
      motionSafety: safety,
      routing,
      incidentCut,
      warnings: this.warnings.filter((w) => w.part === id),
    };
  }

  // ---------------------------------------------------------------- 视图/快照

  commandView(cmd) {
    return {
      id: cmd.id,
      mountId: cmd.mountId,
      partId: cmd.partId,
      generationId: cmd.generationId,
      requested: cmd.requested,
      ackRef: cmd.ackRef ?? null,
      linkLost: cmd.linkLost ? { segment: cmd.linkLost.segment } : null,
      stop: cmd.stop ? { position: cmd.stop.position } : null,
      loss: cmd.loss ? { removed: cmd.loss.removed, travel: cmd.loss.travel } : null,
      status: cmd.status,
    };
  }

  generationView(gen) {
    return { ...gen };
  }

  faceView(fs) {
    return {
      face: fs.face,
      target: fs.target ? cloneInterval(fs.target) : null,
      lossTotal: fs.lossTotal,
      lossCount: fs.lossCount,
      hasStop: fs.hasStop,
      state: fs.state,
      sufficient: fs.sufficient,
      sufficiencyReasons: fs.sufficiencyReasons,
      lastReading: fs.lastReading ?? null,
    };
  }

  transferView(t) {
    return { ...t };
  }

  partView(part) {
    return {
      id: part.id,
      spec: JSON.parse(JSON.stringify(part.spec)),
      thickness: {
        interval: cloneInterval(part.thickness.interval),
        confirmed: part.thickness.confirmed,
        confirmedSource: part.thickness.confirmedSource,
        evidenceCount: part.thickness.evidence.length,
        reconciliation: part.thickness.reconciliation,
      },
      ledgerLoss: part.ledgerLoss,
      route: part.route,
      location: part.location,
      activeGenerationId: part.activeGenerationId,
      generations: part.generations.map((g) => this.generationView(g)),
      faces: Object.fromEntries(Object.keys(part.faces).sort().map((f) => [f, this.faceView(part.faces[f])])),
      transfer: part.transfer ? this.transferView(part.transfer) : null,
      pickup: part.pickup,
      offer: part.offer,
      commandIds: [...part.commandIds],
    };
  }

  /** 完整 JSON 安全快照（供 CLI / HTTP / 测试断言）。 */
  snapshot() {
    return {
      name: this.name,
      version: this.version,
      seq: this.seq,
      protocol: { ...this.protocol },
      plan: this.plan ? JSON.parse(JSON.stringify(this.plan)) : null,
      machine: { ...this.machine, activeCommandIds: [...this.machine.activeCommandIds] },
      mounts: Object.fromEntries([...this.mountDefs.entries()].map(([id, m]) => [id, { ...m }])),
      parts: Object.fromEntries([...this.parts.entries()].map(([id, p]) => [id, this.partView(p)])),
      commands: Object.fromEntries([...this.commands.entries()].map(([id, c]) => [id, this.commandView(c)])),
      transfers: this.transfers.map((t) => this.transferView(t)),
      warnings: this.warnings.map((w) => ({ ...w })),
      log: this.log.map((entry) => ({ ...entry })),
    };
  }
}

export function depthRangeText(range) {
  if (range === null || range === undefined) return '无可行切深（任何切深都不能保证落入制式）';
  if (range[0] === range[1]) return `${range[0]} u（唯一保证切深）`;
  return `${range[0]}~${range[1]} u`;
}

/** 便捷工厂：加载资料对象并回放 history，返回就绪引擎。 */
export function createSimulation(caseData, { replayHistory = true } = {}) {
  const sim = new PolishSimulation(caseData);
  if (replayHistory) sim.applyHistory();
  return sim;
}
