// 区间算术与长度单位工具。
// 本项目所有厚度、余量、实测行程均为合成长度单位（记作 u），
// 但不同报数通道属于不同参考帧（整板厚度 / 单面工装基准 / 机床行程），
// 区间运算只在同一参考帧内进行。

export const UNIT = 'u';

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 判断是否为合法闭区间 [lo, hi]，端点允许相等（点读数）。 */
export function isInterval(value) {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    isFiniteNumber(value[0]) &&
    isFiniteNumber(value[1]) &&
    value[0] <= value[1]
  );
}

export function normalizeInterval(value, label = '区间') {
  if (!isInterval(value)) {
    throw new Error(`${label}必须是 [下限, 上限] 两个有限数，收到：${JSON.stringify(value)}`);
  }
  return [value[0], value[1]];
}

/** 闭区间包含判定，端点包含。 */
export function contains(interval, x) {
  return isInterval(interval) && isFiniteNumber(x) && interval[0] <= x && x <= interval[1];
}

export function pointInterval(x) {
  if (!isFiniteNumber(x)) throw new Error(`点读数必须是有限数，收到：${JSON.stringify(x)}`);
  return [x, x];
}

export function overlaps(a, b) {
  return isInterval(a) && isInterval(b) && a[0] <= b[1] && b[0] <= a[1];
}

/** 两个闭区间的交集；不相交返回 null。 */
export function intersect(a, b) {
  if (!isInterval(a) || !isInterval(b)) return null;
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo <= hi ? [lo, hi] : null;
}

/** 一组区间的连续交集；任一不相交返回 null。 */
export function intersectAll(intervals) {
  return intervals.reduce((acc, current) => (acc === null ? null : intersect(acc, current)), [
    ...intervals[0],
  ]);
}

/** 切去 depth 后，厚度区间整体平移：[lo-d, hi-d]。 */
export function shiftRemoval(interval, depth) {
  if (!isInterval(interval)) throw new Error('shiftRemoval：区间非法');
  if (!isFiniteNumber(depth) || depth < 0) throw new Error(`去料深度必须是非负数：${depth}`);
  return [interval[0] - depth, interval[1] - depth];
}

/**
 * 由原始厚度区间反推已去料区间（相对 stock）：
 * 厚度 t ∈ [lo, hi] 等价于 loss = stock - t ∈ [stock-hi, stock-lo]。
 */
export function lossIntervalFromStock(stock, thicknessInterval) {
  normalizeInterval(thicknessInterval, '厚度区间');
  if (!isFiniteNumber(stock)) throw new Error(`板厚 stock 必须是有限数：${stock}`);
  return [stock - thicknessInterval[1], stock - thicknessInterval[0]];
}

/**
 * 求“下一刀切 depth（按确定去料计）后，整个信念区间仍落在规格区间 spec 内”
 * 的可行深度范围 d ∈ [minDepth, maxDepth]（d >= 0，闭区间端点包含）。
 *
 * 条件：[lo-d, hi-d] ⊆ [s0, s1]
 *   => d <= lo - s0  且  d >= hi - s1
 * 返回 null 表示不存在任何能保证落入规格的切深（例如只能靠不切或证据不足）。
 */
export function feasibleDepthRange(belief, spec) {
  const b = normalizeInterval(belief, '当前厚度信念');
  const s = normalizeInterval(spec, '规格区间');
  const minDepth = Math.max(0, b[1] - s[1]);
  const maxDepth = b[0] - s[0];
  return minDepth <= maxDepth ? [minDepth, maxDepth] : null;
}

/**
 * 保守安全切深上限：用信念下限（最坏情况）减去总厚度下限 stockMin。
 * 切深不超过该值才能保证切后最薄处仍 >= stockMin（端点包含）。
 */
export function safeDepthAgainstStockMin(beliefLo, stockMin) {
  if (!isFiniteNumber(beliefLo) || !isFiniteNumber(stockMin)) {
    throw new Error('safeDepthAgainstStockMin：参数必须是有限数');
  }
  return beliefLo - stockMin;
}

/**
 * 评估一个厚度点/区间对某制式（如 rough/fine）的符合情况。
 * - 点值：inside / below / above；
 * - 区间信念：guaranteed（整体在制式内）/ possible（仅部分相交，含端点接触）/ none。
 * 端点包含，故恰好等于边界算 inside / guaranteed。
 */
export function evaluateSpec(thickness, spec) {
  const s = normalizeInterval(spec, '制式区间');
  if (isInterval(thickness)) {
    const t = thickness;
    if (t[0] >= s[0] && t[1] <= s[1]) {
      const boundary = t[0] === s[0] || t[1] === s[1];
      return {
        status: 'guaranteed',
        match: true,
        guaranteed: true,
        possible: true,
        boundary,
        side: boundary ? (t[0] === s[0] ? 'lower' : 'upper') : null,
        interval: t,
        spec: s,
      };
    }
    if (overlaps(t, s)) {
      const touch = t[0] === s[1] || t[1] === s[0] || contains(s, t[0]) || contains(s, t[1]);
      return {
        status: 'possible',
        match: false,
        guaranteed: false,
        possible: true,
        boundaryTouch: touch,
        overlap: intersect(t, s),
        interval: t,
        spec: s,
      };
    }
    return {
      status: t[1] < s[0] ? 'below' : 'above',
      match: false,
      guaranteed: false,
      possible: false,
      interval: t,
      spec: s,
    };
  }
  const x = thickness;
  if (!isFiniteNumber(x)) throw new Error(`厚度读数非法：${JSON.stringify(thickness)}`);
  if (contains(s, x)) {
    const boundary = x === s[0] || x === s[1];
    return {
      status: 'inside',
      match: true,
      guaranteed: true,
      possible: true,
      boundary,
      side: boundary ? (x === s[0] ? 'lower' : 'upper') : null,
      value: x,
      spec: s,
    };
  }
  return {
    status: x < s[0] ? 'below' : 'above',
    match: false,
    guaranteed: false,
    possible: false,
    value: x,
    spec: s,
  };
}

/** 终端/报告用数字格式化：整数不带小数点，其余最多保留 3 位。 */
export function fmt(value) {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(3)));
}

export function fmtInterval(interval) {
  if (!isInterval(interval)) return String(interval);
  return `[${fmt(interval[0])}, ${fmt(interval[1])}]`;
}

/** 深度区间的中文表达，如 [1, 2] -> “1~2 u”。 */
export function fmtDepthRange(range) {
  if (range === null || range === undefined) return '无可行切深';
  if (range[0] === range[1]) return `${fmt(range[0])} u`;
  return `${fmt(range[0])}~${fmt(range[1])} u`;
}
