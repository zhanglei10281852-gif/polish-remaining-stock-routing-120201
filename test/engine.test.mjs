import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  contains,
  evaluateSpec,
  feasibleDepthRange,
  lossIntervalFromStock,
} from '../src/interval.mjs';
import { parseEvent } from '../src/events.mjs';
import { PolishSimulation, createSimulation } from '../src/engine.mjs';
import { runWalkthrough } from '../src/walkthrough.mjs';

const caseData = JSON.parse(
  await readFile(new URL('../inputs/case.json', import.meta.url), 'utf8'),
);

describe('区间算术与制式端点', () => {
  test('端点包含：8 与 10 都属于 rough [8,10]', () => {
    assert.equal(contains([8, 10], 8), true);
    assert.equal(contains([8, 10], 10), true);
    assert.equal(contains([8, 10], 7.999), false);
    const atLower = evaluateSpec(8, [8, 10]);
    assert.equal(atLower.match, true);
    assert.equal(atLower.boundary, true);
    assert.equal(atLower.side, 'lower');
    const atUpper = evaluateSpec(10, [8, 10]);
    assert.equal(atUpper.boundary, true);
    assert.equal(atUpper.side, 'upper');
    assert.equal(evaluateSpec(11, [8, 10]).status, 'above');
    assert.equal(evaluateSpec(7, [9, 10]).status, 'below');
  });

  test('可行切深区间把信念整体送入制式', () => {
    // P 事故后信念 [9,11]，粗件 [8,10]：恰好切 1
    assert.deepEqual(feasibleDepthRange([9, 11], [8, 10]), [1, 1]);
    // 精磨 [9,10]：任何非负切深都不能保证（切 0 时上限 11 超出）
    assert.equal(feasibleDepthRange([9, 11], [9, 10]), null);
    // Q 信念 [12,13]，粗件 [8,12]：切 1~4
    assert.deepEqual(feasibleDepthRange([12, 13], [8, 12]), [1, 4]);
    // P 补测确认 10，精磨 [9,10]：切 0~1
    assert.deepEqual(feasibleDepthRange([10, 10], [9, 10]), [0, 1]);
  });

  test('厚度区间反推去料区间', () => {
    assert.deepEqual(lossIntervalFromStock(12, [9, 11]), [1, 3]);
    assert.deepEqual(lossIntervalFromStock(13, [12, 13]), [0, 1]);
  });
});

describe('事件线协议与参考帧', () => {
  test('各事件元组解析出正确字段与帧', () => {
    const stop = parseEvent(caseData.inputs.stop);
    assert.equal(stop.kind, 'stopSeen');
    assert.equal(stop.travelPos, 5);
    assert.equal(stop.frame, 'machine-travel');

    const loss = parseEvent(caseData.inputs.last);
    assert.equal(loss.removed, 2);
    assert.equal(loss.travel, 4);
    assert.equal(loss.frame, 'plate-thickness');

    const face = parseEvent(caseData.inputs.faceB);
    assert.equal(face.frame, 'face-local');
    assert.equal(face.face, 'B');
    assert.deepEqual(face.interval, [0, 1]);
    assert.equal(face.install, 7);

    const probe = parseEvent(caseData.inputs.freshProbe);
    assert.equal(probe.frame, 'plate-thickness');
    assert.deepEqual(probe.interval, [10, 10]);
  });

  test('畸形事件给出带类型的中文错误', () => {
    assert.throws(() => parseEvent(['nope', 'x']), /未知事件类型/);
    assert.throws(() => parseEvent(['probe', 'p1', 'P', '[bad]']), /区间/);
    assert.throws(() => parseEvent(['probeFace', 'P', 'm2', 'B!', [0, 1]]), /面别/);
    assert.throws(() => parseEvent([]), /非空数组/);
  });
});

describe('事故历史回放', () => {
  test('history 重建 P/m1/A 与丢失段回报', () => {
    const sim = createSimulation(caseData);
    assert.equal(sim.seq, 4);
    const P = sim.parts.get('P');
    assert.deepEqual(P.thickness.interval, [9, 11]);
    assert.equal(P.activeGenerationId, 'm1#1');
    assert.equal(P.generations[0].face, 'A');
    const cmd = sim.commands.get('cmd1');
    assert.equal(cmd.requested, 3);
    assert.equal(cmd.linkLost.segment, 2);
    assert.equal(cmd.stop, null);
    assert.equal(cmd.loss, null);
    assert.equal(sim.machine.telemetry, 'lost');
    assert.equal(sim.warnings.some((w) => w.code === 'REPORT_GAP'), true);
  });

  test('没有 stopSeen 时转序被安全联锁拦截', () => {
    const sim = createSimulation(caseData);
    const safety = sim.motionSafety('P');
    assert.equal(safety.safe, false);
    assert.deepEqual(safety.blockingCommands.map((c) => c.id), ['cmd1']);
    assert.throws(
      () => sim.transferToRough('P'),
      (error) => error.code === 'STOP_SEEN_REQUIRED' && /stopSeen/.test(error.message),
    );
    // 拦截后没有产生转序单、状态仍在机台
    assert.equal(sim.parts.get('P').transfer, null);
    assert.equal(sim.parts.get('P').route, 'on-machine');
  });

  test('盲目重跑原计划 3 u 会破 stockMin；安全上限是 1 u', () => {
    const sim = createSimulation(caseData);
    const original = sim.planCut('P', { depth: 3, mountId: 'm1' });
    assert.equal(original.stockMinCheck.safe, false);
    assert.equal(original.stockMinCheck.worstFinalThickness, 6);
    assert.equal(original.stockMinCheck.maxSafeDepth, 1);
    assert.equal(original.allowed, false);
    assert.ok(original.codes.includes('CUT_WOULD_VIOLATE_STOCKMIN'));

    const retry = sim.planCut('P', { depth: 2, mountId: 'm1' });
    assert.equal(retry.stockMinCheck.worstFinalThickness, 7);
    assert.equal(retry.allowed, false);

    const safe = sim.planCut('P', { depth: 1, mountId: 'm1' });
    assert.equal(safe.allowed, true);
    assert.equal(safe.stockMinCheck.worstFinalThickness, 8); // 端点恰好等于 stockMin
  });
});

describe('分支 A：补测再继续 + 翻面 B', () => {
  test('精确补测与迟到 loss 互相印证，翻面读数不污染整板台账', () => {
    const sim = createSimulation(caseData);
    sim.applyTuple(caseData.inputs.stop);
    sim.applyTuple(caseData.inputs.freshProbe);
    const P = sim.parts.get('P');
    assert.equal(P.thickness.confirmed, 10);
    assert.equal(P.thickness.confirmedSource, 'fine1');

    const lossResult = sim.applyTuple(caseData.inputs.last);
    assert.equal(lossResult.code, 'LOSS_APPLIED');
    assert.equal(P.ledgerLoss, 2);
    assert.equal(P.thickness.confirmed, 10); // 12-2=10 与补测一致，不覆盖
    assert.equal(P.faces.A.sufficient, true); // 有 loss、目标 [1,3] 内含 2、有 stop

    sim.applyTuple(caseData.control.rollover);
    assert.equal(P.activeGenerationId, 'm2#1');
    assert.equal(P.generations.find((g) => g.id === 'm2#1').datum, 7);

    sim.applyTuple(caseData.inputs.faceB);
    const B = P.faces.B;
    assert.equal(B.lastReading.frame, 'face-local');
    assert.deepEqual(B.lastReading.interval, [0, 1]);
    // 面帧读数不得改变整板厚度信念或去料台账
    assert.deepEqual(P.thickness.interval, [10, 10]);
    assert.equal(P.ledgerLoss, 2);
    assert.equal(B.sufficient, false);
    assert.ok(B.sufficiencyReasons.some((r) => /尚无 loss/.test(r)));

    const routing = sim.checkRouting('P');
    assert.equal(routing.eligible.rough, true); // 10 ∈ [8,10]
    assert.equal(routing.eligible.fine, false); // 厚度够但 B 面闸门不过
    assert.equal(routing.faceGate.pass, false);
    assert.deepEqual(routing.faceGate.faces.map((f) => [f.face, f.sufficient]), [['A', true], ['B', false]]);

    const recB = sim.recommendNextCut('P', 'm2');
    // 要保住精磨 [9,10]：切深 0~1，与 B 目标带 [1,2] 交集只剩 1
    assert.deepEqual(recB.gradeRanges.fine.guaranteedDepth, [0, 1]);
    assert.deepEqual(recB.gradeRanges.fine.withinFaceTarget, [1, 1]);
    // 粗件 [8,10]：切深 0~2，与目标带交集 [1,2]
    assert.deepEqual(recB.gradeRanges.rough.guaranteedDepth, [0, 2]);
    assert.deepEqual(recB.gradeRanges.rough.withinFaceTarget, [1, 2]);
    assert.equal(recB.maxSafeDepthAgainstStockMin, 2); // 10-8
  });

  test('stopSeen 后联锁放行转序（本分支继续加工不转序，仅验证安全态）', () => {
    const sim = createSimulation(caseData);
    assert.equal(sim.motionSafety('P').safe, false);
    sim.applyTuple(caseData.inputs.stop);
    const safety = sim.motionSafety('P');
    assert.equal(safety.safe, true);
    assert.equal(sim.machine.status, 'stopped');
    assert.equal(sim.commands.get('cmd1').stop.position, 5);
  });
});

describe('分支 B：转粗件 + 下站取料 + 旧回执重达', () => {
  test('完整路由链路与幂等扣账', () => {
    const sim = createSimulation(caseData);
    sim.applyTuple(caseData.inputs.stop);

    const first = sim.applyTuple(caseData.inputs.last);
    assert.equal(first.duplicate, false);
    assert.equal(first.data.ledgerLoss, 2);

    const transfer = sim.transferToRough('P');
    assert.equal(transfer.code, 'TRANSFER_ISSUED');
    assert.match(transfer.transfer.id, /^TR-P-001$/);
    assert.equal(sim.parts.get('P').route, 'transferring');

    const pickup = sim.applyTuple(caseData.control.pickup);
    assert.equal(pickup.code, 'PICKUP_RECORDED');
    const routing = pickup.data.routing;
    assert.equal(routing.thickness.used, 8);
    assert.equal(routing.eligible.rough, true);
    assert.equal(routing.eligible.fine, false);
    assert.equal(routing.recommendedRoute, 'rough');
    assert.equal(routing.grades.rough.evaluation.boundary, true);
    assert.equal(routing.grades.fine.evaluation.status, 'below');
    assert.equal(sim.parts.get('P').route, 'at-rough');
    assert.equal(sim.parts.get('P').transfer.status, 'received');

    // 同一旧回执在转序后再次到达
    const dup = sim.applyTuple(caseData.control.duplicate);
    assert.equal(dup.duplicate, true);
    assert.equal(dup.code, 'RECEIPT_DUPLICATE_LOSS');
    assert.equal(dup.data.deductedAgain, false);
    assert.equal(dup.data.ledgerLossAfter, 2);
    assert.match(dup.message, /原始切削事实/);
    assert.match(dup.message, /m1#1/);

    // 台账与确认厚度均未被重复事件改变
    const P = sim.parts.get('P');
    assert.equal(P.ledgerLoss, 2);
    assert.equal(P.thickness.confirmed, 8);
    const lossLog = sim.log.filter((entry) => entry.kind === 'loss');
    assert.equal(lossLog.length, 2);
    assert.equal(lossLog[0].duplicate, false);
    assert.equal(lossLog[1].duplicate, true);

    // 已实接的板不能再次转序
    assert.throws(() => sim.transferToRough('P'), (e) => e.code === 'PART_ALREADY_RECEIVED');
  });

  test('不同内容的同一命令 loss 被判定为冲突而非重复记账', () => {
    const sim = createSimulation(caseData);
    sim.applyTuple(caseData.inputs.stop);
    sim.applyTuple(caseData.inputs.last); // removed=2
    assert.throws(
      () => sim.applyTuple(['loss', 'cmd1', 'm1', 3, 4]),
      (e) => e.code === 'LOSS_CONFLICT',
    );
    assert.equal(sim.parts.get('P').ledgerLoss, 2);
  });
});

describe('独立工件 Q 不受 P 约束连坐', () => {
  test('Q 的读数、规划与流转独立办理', () => {
    const sim = createSimulation(caseData); // 仅回放 P 的 history
    assert.equal(sim.parts.get('Q').thickness.interval, null);
    assert.equal(sim.parts.get('Q').ledgerLoss, 0);
    assert.equal(sim.motionSafety('Q').safe, true); // Q 无命令

    sim.applyTuple(caseData.inputs.freshPart);
    assert.deepEqual(sim.parts.get('Q').thickness.interval, [12, 13]);

    const routing = sim.checkRouting('Q');
    assert.equal(routing.grades.rough.evaluation.status, 'possible');
    assert.equal(routing.eligible.rough, false); // 区间信念下不能保证
    assert.equal(routing.eligible.fine, false); // Q 无 fine 制式

    const rec = sim.recommendNextCut('Q', 'mQ');
    assert.deepEqual(rec.gradeRanges.rough.guaranteedDepth, [1, 4]);

    const plan = sim.planCut('Q', { depth: 1, mountId: 'mQ' });
    assert.deepEqual(plan.predictedInterval, [11, 12]);
    assert.equal(plan.gradeChecks.rough.evaluation.match, true);

    // 同一时刻 P 仍被联锁拦截，Q 却可以独立开转序
    assert.equal(sim.motionSafety('P').safe, false);
    const qTransfer = sim.transferToRough('Q');
    assert.equal(qTransfer.code, 'TRANSFER_ISSUED');
    assert.equal(sim.parts.get('P').route, 'on-machine');
    assert.equal(sim.parts.get('Q').route, 'transferring');
  });
});

describe('新板规格可反复办理', () => {
  test('自定义 case：命令-停稳-转序-取料-精磨判定全链路', () => {
    const custom = {
      name: 'custom-board-R',
      parts: { R: { stock: 20, stockMin: 14, rough: [14, 18], fine: [15, 17] } },
      mounts: { mR: { part: 'R', face: 'A' } },
      history: [],
      stopProtocol: { stopDrainNeeds: 'stopSeen', safeWhileRunning: false },
    };
    const sim = new PolishSimulation(custom);
    assert.deepEqual(sim.planningBelief(sim.parts.get('R')).interval, [20, 20]);

    sim.applyTuple(['probe', 'rc1', 'R', [16, 18], 1]);
    assert.deepEqual(sim.parts.get('R').thickness.interval, [16, 18]);

    sim.applyTuple(['feedAck', 'cmdR', 'mR', 5, 1]);
    assert.equal(sim.motionSafety('R').safe, false);
    assert.throws(() => sim.transferToRough('R'), (e) => e.code === 'STOP_SEEN_REQUIRED');

    sim.applyTuple(['stopSeen', 'cmdR', 'mR', 9]);
    assert.equal(sim.motionSafety('R').safe, true);
    sim.transferToRough('R');

    const pickup = sim.applyTuple(['pickup', 'R', 'rough', 16]);
    const routing = pickup.data.routing;
    assert.equal(routing.eligible.rough, true);
    assert.equal(routing.eligible.fine, true); // 16 ∈ [15,17]，且无 fineBothFaces 闸门
    assert.equal(routing.recommendedRoute, 'fine');

    // 同一会话/同一套接口还能承载另一块全新规格的板（反复办理）
    const second = new PolishSimulation({
      parts: { S: { stock: 30, stockMin: 20, rough: [20, 26] } },
      mounts: { mS: { part: 'S', face: 'A' } },
    });
    second.applyTuple(['probe', 'rs', 'S', [24, 28]]);
    assert.deepEqual(second.parts.get('S').thickness.interval, [24, 28]);
    const recS = second.recommendNextCut('S', 'mS');
    assert.deepEqual(recS.gradeRanges.rough.guaranteedDepth, [2, 4]); // [24-d,28-d]⊆[20,26]
  });
});

describe('仅有命令回执时的保守余量规划', () => {
  test('无测头时按 ACK 命令最坏可能去料构造信念，盲目重切仍被拦截', () => {
    const commandOnly = {
      name: 'command-only',
      parts: { T: { stock: 12, stockMin: 8, rough: [8, 10], fine: [9, 10] } },
      mounts: { mT: { part: 'T', face: 'A' } },
      history: [
        ['feedAck', 'c1', 'mT', 3, 1],
        ['linkLost', 'c1', 2],
      ],
      stopProtocol: { stopDrainNeeds: 'stopSeen', safeWhileRunning: false },
    };
    const sim = createSimulation(commandOnly);
    const belief = sim.planningBelief(sim.parts.get('T'));
    // 只有 ACK：已去料可能为 0~3，厚度信念保守为 [9,12]
    assert.deepEqual(belief.interval, [9, 12]);
    assert.equal(belief.basis, 'command-ack-conservative');

    const rerun = sim.planCut('T', { depth: 3, mountId: 'mT' });
    assert.equal(rerun.stockMinCheck.worstFinalThickness, 6); // 9-3
    assert.equal(rerun.stockMinCheck.safe, false);
    assert.equal(rerun.stockMinCheck.maxSafeDepth, 1); // 信念下限 9 - stockMin 8
    assert.equal(rerun.allowed, false);

    const careful = sim.planCut('T', { depth: 1, mountId: 'mT' });
    assert.equal(careful.allowed, true);
    // 联锁同样要求 stopSeen
    assert.throws(() => sim.transferToRough('T'), (e) => e.code === 'STOP_SEEN_REQUIRED');
  });

  test('pickup 在缺少 stopSeen 时仍记事实但登记安全告警', () => {
    const sim = createSimulation(caseData); // history 后 cmd1 未停稳
    const pickup = sim.applyTuple(caseData.control.pickup); // 直接取料（非常规顺序）
    assert.equal(pickup.code, 'PICKUP_RECORDED'); // 回执是实物事实，不拒绝
    assert.equal(pickup.data.motionSafety.safe, false);
    assert.ok(sim.warnings.some((w) => w.code === 'PICKUP_WITHOUT_STOP_SEEN'));
    assert.equal(pickup.data.routing.recommendedRoute, 'rough'); // 8 仍驱动制式判定
  });
});

describe('标准走查报告', () => {
  test('runWalkthrough 四会话与关键事实齐全且可 JSON 序列化', () => {
    const report = runWalkthrough(caseData);
    assert.equal(report.ok, true);
    assert.deepEqual(report.sessions.map((s) => s.id), [
      'incident-diagnosis',
      'remeasure-continue',
      'transfer-rough',
      'independent-Q',
    ]);
    assert.ok(report.conclusions.length >= 8);
    JSON.stringify(report); // 不抛

    const f = report.facts;
    assert.deepEqual(f.P.historyThicknessInterval, [9, 11]);
    assert.equal(f.P.originalCut.stockMinSafe, false);
    assert.equal(f.P.guardBlockedBeforeStop, true);
    assert.equal(f.P.remeasureConfirmed, 10);
    assert.equal(f.P.activeGenerationAfterRollover, 'm2#1');
    assert.equal(f.P.fineEligibleAfterRemeasure, false);
    assert.equal(f.P.roughEligibleAfterPickup, true);
    assert.equal(f.P.fineEligibleAfterPickup, false);
    assert.equal(f.P.ledgerLossAfterDuplicate, 2);
    assert.equal(f.P.duplicateDeduplicated, true);
    assert.deepEqual(f.Q.feasibleCutDepthToRough, [1, 4]);
    assert.equal(f.Q.independent, true);
  });
});
