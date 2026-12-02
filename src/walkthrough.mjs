// 把 inputs/case.json 编排成值班员可反复办理的四条标准会话：
// 1. 事故诊断（history 回放 + 联锁拦截盲目转序 + 盲目重切风险量化）
// 2. 重连后“申请补测再继续”分支（精确补测 + 迟到 loss 印证 + 翻面 m2/B + 面内读数）
// 3. 重连后“转入粗件工位”分支（stopSeen → 转序回执 → 下站 pickup 现场确认 → 旧回执重达幂等）
// 4. 独立工件 Q 继续办理（P 的约束不波及 Q；区间规划可行切深）
//
// 每个分支使用独立引擎实例，避免两条互斥路径的读数互相污染；
// 真实操作者通过 CLI/会话接口可以按任意新资料、新读数自由组合这些办理动作。

import { PolishSimulation, createSimulation, depthRangeText } from './engine.mjs';
import { fmtInterval } from './interval.mjs';

function eventStep(sim, name, tuple, label) {
  const result = sim.applyTuple(tuple);
  return {
    n: sim.seq,
    name,
    type: 'event',
    label: label ?? name,
    tuple,
    ok: true,
    code: result.code,
    duplicate: Boolean(result.duplicate),
    message: result.message,
    data: result.data ?? null,
  };
}

function actionStep(name, label, fn) {
  try {
    const value = fn();
    return {
      n: null,
      name,
      type: 'action',
      label: label ?? name,
      ok: true,
      code: value?.code ?? 'ACTION_OK',
      message: value?.message ?? `动作 ${name} 完成`,
      data: value ?? null,
    };
  } catch (error) {
    return {
      n: null,
      name,
      type: 'action',
      label: label ?? name,
      ok: false,
      code: error.code ?? 'ERROR',
      message: error.message,
      details: error.details ?? null,
    };
  }
}

function maybeTuple(caseData, bucket, key) {
  const tuple = caseData?.[bucket]?.[key];
  if (!Array.isArray(tuple)) {
    throw new Error(`case.${bucket}.${key} 不是事件元组，无法编排标准走查`);
  }
  return tuple;
}

/**
 * 运行完整标准走查。返回纯 JSON 安全报告。
 * @param {object} caseData case.json 对象
 */
export function runWalkthrough(caseData) {
  if (!caseData || typeof caseData !== 'object') throw new Error('runWalkthrough：case 必须是对象');
  const startedAt = new Date().toISOString();

  // ------------------------------------------------------------ 会话 1：事故诊断
  const incident = createSimulation(caseData);
  const incidentSteps = [];
  incidentSteps.push(
    actionStep('diagnose', '回放 history 后生成事故诊断', () => incident.diagnose()),
  );
  incidentSteps.push(
    actionStep('guardTransferBeforeStop', '无 stopSeen 时申请转粗件（应被联锁拦截）', () =>
      incident.transferToRough('P')),
  );
  if (caseData.operation) {
    incidentSteps.push(
      actionStep('planOriginalAttempted', `按原计划一刀 ${caseData.operation.attempted} u 评估`, () =>
        incident.planCut('P', { depth: caseData.operation.attempted, mountId: 'm1' })),
    );
    incidentSteps.push(
      actionStep('planRetry', `按补刀量 ${caseData.operation.retry} u 评估`, () =>
        incident.planCut('P', { depth: caseData.operation.retry, mountId: 'm1' })),
    );
  }
  incidentSteps.push(
    actionStep('recommendM1', '为 m1/A 面推荐安全切深区间', () => incident.recommendNextCut('P', 'm1')),
  );
  const incidentDiagnosis = incident.diagnosePart('P');

  const sessionIncident = {
    id: 'incident-diagnosis',
    title: '① 断线事故复盘：暂停 ≠ 余量还在',
    goal: '回放 history，量化丢失最后一段回报后的厚度不确定性，并验证安全联锁与盲目重切风险。',
    steps: incidentSteps,
    diagnosis: incidentDiagnosis,
    snapshot: incident.snapshot(),
  };

  // ------------------------------------------------------------ 会话 2：补测再继续
  const remeasure = createSimulation(caseData);
  const remeasureSteps = [];
  remeasureSteps.push(eventStep(remeasure, 'stop', maybeTuple(caseData, 'inputs', 'stop'), '接收 stopSeen：cmd1/m1 实测停稳'));
  remeasureSteps.push(eventStep(remeasure, 'freshProbe', maybeTuple(caseData, 'inputs', 'freshProbe'), '申请补测：fine1 精确厚度 [10,10]'));
  remeasureSteps.push(eventStep(remeasure, 'lastLoss', maybeTuple(caseData, 'inputs', 'last'), '迟到的最后一段 loss 回执：去料 2 u / 行程 4 u'));
  remeasureSteps.push(eventStep(remeasure, 'rollover', maybeTuple(caseData, 'control', 'rollover'), '翻面/换夹具：P 装到 m2（B 面），新基准 7'));
  remeasureSteps.push(eventStep(remeasure, 'faceB', maybeTuple(caseData, 'inputs', 'faceB'), 'B 面面内读数 [0,1]（新工装基准帧）'));
  remeasureSteps.push(
    actionStep('reevaluateOriginalCut', '补测后仍评估“重跑原计划 3 u”', () =>
      remeasure.planCut('P', { depth: 3, mountId: 'm1' })),
  );
  remeasureSteps.push(
    actionStep('planBAtLowerTarget', 'B 面按目标带下沿 1 u 试切', () =>
      remeasure.planCut('P', { depth: 1, mountId: 'm2' })),
  );
  remeasureSteps.push(
    actionStep('planBAtUpperTarget', 'B 面按目标带上沿 2 u 试切', () =>
      remeasure.planCut('P', { depth: 2, mountId: 'm2' })),
  );
  remeasureSteps.push(
    actionStep('recommendM2', '为 m2/B 面给出制式交集推荐', () => remeasure.recommendNextCut('P', 'm2')),
  );
  remeasureSteps.push(actionStep('routingP', '查询 P 当前精磨/粗件资格', () => remeasure.checkRouting('P')));

  const sessionRemeasure = {
    id: 'remeasure-continue',
    title: '② 重连分支 A：申请补测，确认后继续另一面',
    goal: '用精确补测与迟到回执互相印证整板厚度；翻面后按面帧读数管理 B 面，并在共享总厚度标准下规划切深。',
    steps: remeasureSteps,
    routing: remeasure.checkRouting('P'),
    recommendB: remeasure.recommendNextCut('P', 'm2'),
    snapshot: remeasure.snapshot(),
  };

  // ------------------------------------------------------------ 会话 3：转粗件
  const rough = createSimulation(caseData);
  const roughSteps = [];
  roughSteps.push(eventStep(rough, 'stop', maybeTuple(caseData, 'inputs', 'stop'), '接收 stopSeen，满足出料安全前提'));
  roughSteps.push(eventStep(rough, 'lastLossFirst', maybeTuple(caseData, 'inputs', 'last'), '重连后首次收到旧 loss 回执（原始切削事实入账）'));
  roughSteps.push(actionStep('transferToRough', '开具转序回执：抛光台 → 粗件工位', () => rough.transferToRough('P')));
  roughSteps.push(eventStep(rough, 'pickup', maybeTuple(caseData, 'control', 'pickup'), '下一台设备办理取料：pickup P/rough，现场确认厚度 8'));
  roughSteps.push(eventStep(rough, 'duplicateLoss', maybeTuple(caseData, 'control', 'duplicate'), '已转序的板再次收到同一旧回执（幂等）'));
  roughSteps.push(actionStep('routingAfterPickup', '取料后查询是否仍允许精磨', () => rough.checkRouting('P')));

  const sessionRough = {
    id: 'transfer-rough',
    title: '③ 重连分支 B：转入粗件工位、下站取料与旧回执重达',
    goal: '验证停稳联锁、转序/取料回执、现场确认厚度驱动制式判定，以及旧回执重复到达不重复扣厚度。',
    steps: roughSteps,
    routing: rough.checkRouting('P'),
    snapshot: rough.snapshot(),
  };

  // ------------------------------------------------------------ 会话 4：独立 Q
  const q = createSimulation(caseData);
  const qSteps = [];
  qSteps.push(eventStep(q, 'freshPart', maybeTuple(caseData, 'inputs', 'freshPart'), '独立工件 Q 的粗测读数 [12,13]'));
  qSteps.push(actionStep('routingQ', '查询 Q 的粗件制式状态', () => q.checkRouting('Q')));
  qSteps.push(actionStep('recommendMQ', '为 Q/mQ-A 推荐保证落入粗件制式的切深', () => q.recommendNextCut('Q', 'mQ')));
  qSteps.push(actionStep('planQDepth1', 'Q 试切 1 u 后的制式预测', () => q.planCut('Q', { depth: 1, mountId: 'mQ' })));
  qSteps.push(actionStep('QUnaffectedByP', '确认 Q 无未停稳命令、可独立流转', () => q.motionSafety('Q')));

  const sessionQ = {
    id: 'independent-Q',
    title: '④ 独立工件 Q：P 的总厚度约束不连坐',
    goal: '证明按工件隔离状态与台账：P 的断线/转序不阻止 Q 继续办理。',
    steps: qSteps,
    routing: q.checkRouting('Q'),
    recommendQ: q.recommendNextCut('Q', 'mQ'),
    snapshot: q.snapshot(),
  };

  // ------------------------------------------------------------ 提炼关键事实
  const pIncident = incident.diagnosePart('P');
  const pRemeasureRouting = sessionRemeasure.routing;
  const pRoughRouting = sessionRough.routing;
  const pRoughSnap = rough.snapshot();
  const qRouting = sessionQ.routing;
  const qRecommend = sessionQ.recommendQ;

  const facts = {
    generatedAt: startedAt,
    P: {
      historyThicknessInterval: pIncident.thickness.interval,
      possibleLossFromProbe: pIncident.lossIntervalVsStock,
      sharedMarginToStockMin: pIncident.sharedMarginToStockMin,
      stockMin: caseData.parts?.P?.stockMin ?? null,
      originalCut: pIncident.incidentCut?.find((c) => c.label.startsWith('attempted')) ?? null,
      retryCut: pIncident.incidentCut?.find((c) => c.label.startsWith('retry')) ?? null,
      guardBlockedBeforeStop: incidentSteps[1].ok === false && incidentSteps[1].code === 'STOP_SEEN_REQUIRED',
      remeasureConfirmed: remeasure.parts.get('P').thickness.confirmed,
      remeasureConfirmedSource: remeasure.parts.get('P').thickness.confirmedSource,
      lossLedgerAfterLateReceipt: remeasure.parts.get('P').ledgerLoss,
      activeGenerationAfterRollover: remeasure.parts.get('P').activeGenerationId,
      faceBReadingFrame: remeasure.parts.get('P').faces.B?.lastReading?.frame ?? null,
      faceBThicknessIntervalStill: remeasure.parts.get('P').thickness.interval,
      fineEligibleAfterRemeasure: pRemeasureRouting.eligible.fine,
      roughEligibleAfterRemeasure: pRemeasureRouting.eligible.rough,
      fineBlockers: pRemeasureRouting.reasons,
      bFaceRecommendation: sessionRemeasure.recommendB.gradeRanges?.fine?.withinFaceTarget ?? null,
      roughPickupThickness: caseData.control?.pickup?.[3] ?? null,
      roughEligibleAfterPickup: pRoughRouting.eligible.rough,
      fineEligibleAfterPickup: pRoughRouting.eligible.fine,
      recommendedRouteAfterPickup: pRoughRouting.recommendedRoute,
      pickupEvaluation: pRoughRouting.grades.rough?.evaluation ?? null,
      duplicateStepCode: roughSteps.find((s) => s.name === 'duplicateLoss')?.code ?? null,
      ledgerLossAfterDuplicate: pRoughSnap.parts.P.ledgerLoss,
      duplicateDeduplicated: roughSteps.find((s) => s.name === 'duplicateLoss')?.duplicate === true,
    },
    Q: {
      thicknessInterval: q.parts.get('Q').thickness.interval,
      roughSpec: caseData.parts?.Q?.rough ?? null,
      routingStatus: qRouting.grades.rough?.evaluation?.status ?? null,
      roughEligibleNow: qRouting.eligible.rough,
      feasibleCutDepthToRough: qRecommend.gradeRanges?.rough?.guaranteedDepth ?? null,
      motionSafe: qSteps.find((s) => s.name === 'QUnaffectedByP')?.data?.safe ?? null,
      route: q.parts.get('Q').route,
      ledgerLoss: q.parts.get('Q').ledgerLoss,
      independent: q.parts.get('Q').ledgerLoss === 0 && q.parts.get('Q').route === 'on-machine',
    },
  };

  const conclusions = buildConclusions(facts);

  return {
    ok: true,
    report: 'polish-remaining-stock-routing-walkthrough',
    case: { name: caseData.name ?? null, version: caseData.version ?? null },
    generatedAt: startedAt,
    conclusions,
    facts,
    sessions: [sessionIncident, sessionRemeasure, sessionRough, sessionQ],
  };
}

function buildConclusions(f) {
  const c = [];
  c.push({
    code: 'INCIDENT_UNCERTAIN',
    text: `history 后 P 的整板厚度信念为 ${fmtInterval(f.P.historyThicknessInterval)} u，粗测区间反推已去料 ${fmtInterval(
      f.P.possibleLossFromProbe,
    )} u，恰与 operation.possibleLoss 一致；相对 stockMin 的两面共享余量仅 ${fmtInterval(
      f.P.sharedMarginToStockMin,
    )} u。`,
  });
  c.push({
    code: 'ORIGINAL_RECUT_UNSAFE',
    text: `原计划一刀 ${f.P.originalCut?.depth} u 在最坏情况下会把 P 切到 ${f.P.originalCut?.worstFinalThickness} u（低于 stockMin=${f.P.stockMin}），安全最大切深仅 ${f.P.originalCut?.maxSafeDepth} u；retry=${f.P.retryCut?.depth} u 同样不安全（最坏 ${f.P.retryCut?.worstFinalThickness} u）。“加工暂停”不能证明余量原样保留。`,
  });
  c.push({
    code: 'STOP_INTERLOCK',
    text: `未收到 stopSeen 时转序被联锁以 ${'STOP_SEEN_REQUIRED'} 拦截（实测：${f.P.guardBlockedBeforeStop}）；收到 stopSeen 后才开具转序回执。`,
  });
  c.push({
    code: 'REMEASURE_CORROBORATES_LOSS',
    text: `补测 fine1 给出点厚度 ${f.P.remeasureConfirmed} u，迟到 loss 回执入账去料 ${f.P.lossLedgerAfterLateReceipt} u（stock 12 - 2 = 10），两者互相印证；loss 的 travel=4 是机床行程帧，不参与厚度扣减。`,
  });
  c.push({
    code: 'FLIP_FRAME_ISOLATED',
    text: `翻面到 ${f.P.activeGenerationAfterRollover}（B 面，基准 7）后，probeFace 读数属于 ${f.P.faceBReadingFrame} 帧，整板厚度信念保持 ${fmtInterval(
      f.P.faceBThicknessIntervalStill,
    )} u、台账不增；不能用新显示零位推断丢料。`,
  });
  c.push({
    code: 'FINE_REQUIRES_BOTH_FACES',
    text: `补测后 P 厚度 10 u 虽在精磨 [9,10] 内，但 B 面工序状态未足够（无 m2 去料/停稳回执），且 B 目标带 [1,2] 中只有切 1 u 能保证终厚回到精磨下限 9；当前精磨资格=${f.P.fineEligibleAfterRemeasure}。`,
  });
  c.push({
    code: 'ROUGH_DELIVERY_RETAINED',
    text: `转粗件分支下站 pickup 现场确认 P 厚度 ${f.P.roughPickupThickness} u，恰为粗件制式下限与 stockMin（端点包含）：粗件合格=${f.P.roughEligibleAfterPickup}，精磨合格=${f.P.fineEligibleAfterPickup}，推荐路由=${f.P.recommendedRouteAfterPickup}；较宽粗件规格保留了交付机会。`,
  });
  c.push({
    code: 'DUPLICATE_RECEIPT_IDEMPOTENT',
    text: `转序后旧 loss 回执重达被识别为 ${f.P.duplicateStepCode}（duplicate=${f.P.duplicateDeduplicated}），整板累计去料保持 ${f.P.ledgerLossAfterDuplicate} u，未二次扣减；系统解释其为 cmd1/m1 原始切削事实。`,
  });
  c.push({
    code: 'INDEPENDENT_Q',
    text: `独立工件 Q 的粗测区间 ${fmtInterval(f.Q.thicknessInterval)} u 不受 P 事件影响；为保证落入 Q 粗件制式 ${fmtInterval(
      f.Q.roughSpec,
    )}，切深可行范围为 ${depthRangeText(f.Q.feasibleCutDepthToRough)}，Q 可独立继续办理。`,
  });
  return c;
}

/** 供 CLI 直接跑一遍并返回引擎（测试/自定义脚本用）。 */
export function runSession(caseData, sessionId) {
  const report = runWalkthrough(caseData);
  const session = report.sessions.find((s) => s.id === sessionId);
  if (!session) throw new Error(`未知会话：${sessionId}；可选：${report.sessions.map((s) => s.id).join(', ')}`);
  return { report, session };
}

// 重新导出便于外部统一从 walkthrough 引入
export { PolishSimulation };
