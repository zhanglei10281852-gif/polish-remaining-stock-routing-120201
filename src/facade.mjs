// 高层便捷门面：把“资料 + 事件序列”一次跑完，返回结果、快照与诊断。
// 适合外部联调脚本 / 隐藏测试以最少代码驱动系统。

import { createSimulation } from './engine.mjs';
import { runWalkthrough } from './walkthrough.mjs';

/**
 * 用资料创建引擎、回放 history，再依次应用额外事件。
 * @returns {{sim: import('./engine.mjs').PolishSimulation, results: any[], snapshot: object, diagnosis: object}}
 */
export function processCase(caseData, extraEvents = []) {
  const sim = createSimulation(caseData);
  const results = sim.applyTuples(extraEvents);
  return {
    sim,
    results,
    snapshot: sim.snapshot(),
    diagnosis: sim.diagnose(),
  };
}

/** 运行内置四条标准走查，返回完整 JSON 报告。 */
export function operatorReport(caseData) {
  return runWalkthrough(caseData);
}

/** 对单条事件做“回放 history + 应用”的一次性办理。 */
export function applyOne(caseData, tuple) {
  const sim = createSimulation(caseData);
  const result = sim.applyTuple(tuple);
  return { result, snapshot: sim.snapshot() };
}
