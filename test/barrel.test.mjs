import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as api from '../index.mjs';

const caseData = JSON.parse(
  await readFile(new URL('../inputs/case.json', import.meta.url), 'utf8'),
);

test('包主入口导出完整 API 且门面可一次性办理', () => {
  for (const name of [
    'PolishSimulation',
    'createSimulation',
    'runWalkthrough',
    'renderTextReport',
    'loadCaseFile',
    'startServer',
    'processCase',
    'applyOne',
    'feasibleDepthRange',
    'evaluateSpec',
    'parseEvent',
  ]) {
    assert.equal(typeof api[name], 'function', `缺少导出 ${name}`);
  }

  const { result, snapshot } = api.applyOne(caseData, ['stopSeen', 'cmd1', 'm1', 5]);
  assert.equal(result.code, 'STOP_SEEN_RECORDED');
  assert.equal(snapshot.machine.status, 'stopped');

  const { results, snapshot: processSnapshot, diagnosis } = api.processCase(caseData, [
    ['loss', 'cmd1', 'm1', 2, 4],
    ['loss', 'cmd1', 'm1', 2, 4],
  ]);
  assert.equal(results[0].code, 'LOSS_APPLIED');
  assert.equal(results[1].duplicate, true);
  assert.equal(diagnosis.parts[0].id, 'P');
  assert.equal(processSnapshot.parts.P.ledgerLoss, 2);
});

test('operatorReport 与渲染文本包含核心裁决', () => {
  const report = api.operatorReport(caseData);
  const text = api.renderTextReport(report);
  assert.match(text, /ORIGINAL_RECUT_UNSAFE/);
  assert.match(text, /DUPLICATE_RECEIPT_IDEMPOTENT/);
  assert.match(text, /INDEPENDENT_Q/);
});
