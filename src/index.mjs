// 抛光台联调系统 · 库入口。
// 用法：
//   import { createSimulation, runWalkthrough, loadCaseFile } from './src/index.mjs';
//   const caseData = await loadCaseFile('inputs/case.json');
//   const sim = createSimulation(caseData);
//   sim.applyTuple(['stopSeen', 'cmd1', 'm1', 5]);
//   const decision = sim.checkRouting('P');
//   const report = runWalkthrough(caseData);

export * from './interval.mjs';
export * from './events.mjs';
export * from './errors.mjs';
export { PolishSimulation, createSimulation, depthRangeText } from './engine.mjs';
export { runWalkthrough, runSession } from './walkthrough.mjs';
export { renderTextReport } from './text-report.mjs';
export { loadCaseFile, bundledCasePath } from './load-case.mjs';
export { createHttpHandler, startServer } from './http.mjs';
export { processCase, operatorReport, applyOne } from './facade.mjs';
