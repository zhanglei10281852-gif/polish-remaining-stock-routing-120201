// 事件元组线协议（与 inputs/case.json 的 history / inputs / control 同一套词汇）。
//
// 所有长度字段都是合成长度单位 u，但参考帧不同：
//   - stock / rough / fine / probe 的区间            -> 整板厚度帧 plate-thickness
//   - loss 的第 4 个字段 removed                     -> 整板去料帧 plate-thickness
//   - loss 的第 5 个字段 travel、stopSeen 的位置      -> 机床行程帧 machine-travel
//   - probeFace 的区间                               -> 单面工装基准帧 face-local
//   - mount 的 datum、probeFace 的 install           -> 工装/探头安装基准（标记读数）
//
// 元组位置约定（数组即消息，字段顺序即协议）：
//   offerFine  [kind, part, ref?]
//   feedAck    [kind, cmdId, mountId, requested, ackRef?]
//   linkLost   [kind, cmdId, segment?]
//   probe      [kind, probeId, part, [lo,hi], install?]
//   probeFace  [kind, part, mountId, face, [lo,hi], install?]
//   stopSeen   [kind, cmdId, mountId, travelPos?]
//   loss       [kind, cmdId, mountId, removed, travel?]
//   pickup     [kind, part, route, thickness]
//   mount      [kind, part, mountId, datum?]

import { EventFormatError } from './errors.mjs';
import { isInterval } from './interval.mjs';

function eventInterval(value, label, tuple) {
  if (!isInterval(value)) {
    throw new EventFormatError(`${label}必须是 [下限, 上限] 两个有限数（端点可相等），实际：${JSON.stringify(value)}`, {
      tuple,
    });
  }
  return [value[0], value[1]];
}

export const EVENT_KINDS = [
  'offerFine',
  'feedAck',
  'linkLost',
  'probe',
  'probeFace',
  'stopSeen',
  'loss',
  'pickup',
  'mount',
] ;

/** 回执/控制类事件：相同元组重复到达按幂等回执处理（不重复记账）。 */
export const RECEIPT_KINDS = new Set([
  'offerFine',
  'feedAck',
  'linkLost',
  'stopSeen',
  'loss',
  'pickup',
  'mount',
]);

const FACE_RE = /^[A-Za-z0-9_\-]+$/;

function needString(tuple, index, what) {
  const value = tuple[index];
  if (typeof value !== 'string' || value.length === 0) {
    throw new EventFormatError(`事件第 ${index + 1} 个字段应为${what}（非空字符串），实际：${JSON.stringify(value)}`, {
      tuple,
      index,
    });
  }
  return value;
}

function needNumber(tuple, index, what, { optional = false, nonNegative = false } = {}) {
  const value = tuple[index];
  if (value === undefined && optional) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new EventFormatError(`事件第 ${index + 1} 个字段应为${what}（有限数），实际：${JSON.stringify(value)}`, {
      tuple,
      index,
    });
  }
  if (nonNegative && value < 0) {
    throw new EventFormatError(`事件第 ${index + 1} 个字段${what}不能为负：${value}`, { tuple, index });
  }
  return value;
}

function needFace(tuple, index) {
  const face = needString(tuple, index, '面别（如 A/B）');
  if (!FACE_RE.test(face)) throw new EventFormatError(`面别格式非法：${face}`, { tuple, index });
  return face.toUpperCase();
}

/**
 * 解析并校验一条事件元组，返回带 kind/字段/参考帧标注的规范化对象。
 * 保留原始 tuple（raw）用于审计与幂等键。
 */
export function parseEvent(tuple) {
  if (!Array.isArray(tuple) || tuple.length === 0) {
    throw new EventFormatError('事件必须是非空数组元组，例如 ["stopSeen","cmd1","m1",5]', { tuple });
  }
  const kind = tuple[0];
  if (typeof kind !== 'string' || !EVENT_KINDS.includes(kind)) {
    throw new EventFormatError(`未知事件类型：${JSON.stringify(kind)}；支持：${EVENT_KINDS.join('、')}`, {
      tuple,
    });
  }

  const base = { kind, raw: tuple, key: JSON.stringify(tuple) };

  switch (kind) {
    case 'offerFine': {
      const part = needString(tuple, 1, '工件号');
      const ref = needNumber(tuple, 2, '报价/工序引用', { optional: true });
      return { ...base, part, ref: ref ?? 0, frame: 'process-offer' };
    }
    case 'feedAck': {
      const cmdId = needString(tuple, 1, '进给命令号');
      const mountId = needString(tuple, 2, '工装号');
      const requested = needNumber(tuple, 3, '请求进给量（去料意图，厚度单位）', { nonNegative: true });
      const ackRef = needNumber(tuple, 4, '回执段/序号', { optional: true, nonNegative: true });
      return { ...base, cmdId, mountId, requested, ackRef, frame: 'command-ack' };
    }
    case 'linkLost': {
      const cmdId = needString(tuple, 1, '进给命令号');
      const segment = needNumber(tuple, 2, '丢失的回报段号', { optional: true, nonNegative: true });
      return { ...base, cmdId, segment, frame: 'gateway-link' };
    }
    case 'probe': {
      const probeId = needString(tuple, 1, '测头编号');
      const part = needString(tuple, 2, '工件号');
      const interval = eventInterval(tuple[3], `粗/精测头 ${probeId} 的厚度区间`, tuple);
      const install = needNumber(tuple, 4, '探头安装基准读数', { optional: true });
      return {
        ...base,
        probeId,
        part,
        interval,
        install,
        frame: 'plate-thickness',
        face: 'WHOLE',
        unit: 'u',
      };
    }
    case 'probeFace': {
      const part = needString(tuple, 1, '工件号');
      const mountId = needString(tuple, 2, '工装号');
      const face = needFace(tuple, 3);
      const interval = eventInterval(tuple[4], `面测头 ${mountId}/${face} 的面内读数区间`, tuple);
      const install = needNumber(tuple, 5, '该工装代探头安装基准', { optional: true });
      return {
        ...base,
        part,
        mountId,
        face,
        interval,
        install,
        frame: 'face-local',
        unit: 'u',
      };
    }
    case 'stopSeen': {
      const cmdId = needString(tuple, 1, '进给命令号');
      const mountId = needString(tuple, 2, '工装号');
      const travelPos = needNumber(tuple, 3, '实测停稳位置（机床行程帧）', { optional: true });
      return { ...base, cmdId, mountId, travelPos, frame: 'machine-travel' };
    }
    case 'loss': {
      const cmdId = needString(tuple, 1, '进给命令号');
      const mountId = needString(tuple, 2, '工装号');
      const removed = needNumber(tuple, 3, '已发生去料（整板厚度帧）', { nonNegative: true });
      const travel = needNumber(tuple, 4, '实际抛光行程读数（机床行程帧）', { optional: true, nonNegative: true });
      return { ...base, cmdId, mountId, removed, travel, frame: 'plate-thickness' };
    }
    case 'pickup': {
      const part = needString(tuple, 1, '工件号');
      const route = needString(tuple, 2, '接收制式/工位（如 rough）');
      const thickness = needNumber(tuple, 3, '后站现场确认厚度', { nonNegative: true });
      return { ...base, part, route, thickness, frame: 'plate-thickness' };
    }
    case 'mount': {
      const part = needString(tuple, 1, '工件号');
      const mountId = needString(tuple, 2, '工装号');
      const datum = needNumber(tuple, 3, '换夹具/翻面后的安装标记基准', { optional: true });
      return { ...base, part, mountId, datum, frame: 'fixture-datum' };
    }
    default:
      throw new EventFormatError(`未实现的事件类型：${kind}`, { tuple });
  }
}

/** 从任意对象/数组解析事件：数组按元组；{event:[...]} / {tuple:[...]} 也接受。 */
export function coerceEvent(input) {
  if (Array.isArray(input)) return parseEvent(input);
  if (input && typeof input === 'object') {
    const tuple = input.event ?? input.tuple ?? input.payload;
    if (Array.isArray(tuple)) return parseEvent(tuple);
  }
  throw new EventFormatError('事件必须是数组元组，或包含 event/tuple/payload 数组的对象', { input });
}

/** 事件的中文人类可读说明（解释“按哪个面、哪个单位、哪个参考帧报数”）。 */
export function describeEvent(event) {
  switch (event.kind) {
    case 'offerFine':
      return `精磨工序邀约：工件 ${event.part}（引用 ${event.ref}）；仅表示精磨计划已提出，不代表任何去料。`;
    case 'feedAck':
      return `进给命令 ${event.cmdId} 在工装 ${event.mountId} 上被设备接收：请求去料意图 ${event.requested} u（厚度帧）${
        event.ackRef != null ? `，回执段/序号 ${event.ackRef}` : ''
      }。ACK 只证明设备收到请求，不证明已切完或停稳。`;
    case 'linkLost':
      return `网关回报链路中断：命令 ${event.cmdId} 的第 ${event.segment ?? '?'} 段回报丢失；机器实际去料量不能由命令回执推定。`;
    case 'probe':
      return `整板粗/精测头 ${event.probeId} 对工件 ${event.part} 报出整板厚度区间 ${JSON.stringify(
        event.interval,
      )} u（整板厚度帧，适用整个板件、不分面）${event.install != null ? `；探头安装基准读数 ${event.install} u 仅作安装溯源，不参与厚度加减` : ''}。`;
    case 'probeFace':
      return `面测头对工件 ${event.part} 装在 ${event.mountId} 的 ${event.face} 面报出面内读数区间 ${JSON.stringify(
        event.interval,
      )} u（单面工装基准帧，基准为该工装代安装标记 ${event.install ?? '未提供'}）。它不是整板厚度，换夹具/翻面后不能用显示零位推断整板丢料。`;
    case 'stopSeen':
      return `设备实测停稳回执 stopSeen：命令 ${event.cmdId} / 工装 ${event.mountId}${
        event.travelPos != null ? `，停稳位置 ${event.travelPos} u（机床行程帧）` : ''
      }；这是允许取料/转序的安全前提。`;
    case 'loss':
      return `旧进给回执 loss：命令 ${event.cmdId} / 工装 ${event.mountId} 记录当前工装代已发生去料 ${event.removed} u（整板厚度帧，计入两面共同消费的总厚度）${
        event.travel != null ? `；同时上报实际抛光行程 ${event.travel} u（机床行程帧，是轴位置而非去料量，不得重复扣厚度）` : ''
      }。`;
    case 'pickup':
      return `后站实接 pickup：工件 ${event.part} 由 ${event.route} 工位接收，现场确认厚度 ${event.thickness} u（整板厚度帧，作为下一站制式判定的 operative 读数）。`;
    case 'mount':
      return `装夹/翻面登记：工件 ${event.part} 换装到工装 ${event.mountId}${
        event.datum != null ? `，新工装代安装标记基准 ${event.datum} u` : ''
      }；此后显示零位属于新参考帧，旧代去料台账仍按整板累计保留。`;
    default:
      return event.kind;
  }
}
