import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, 'polish.mjs');
const casePath = join(root, 'inputs', 'case.json');

function runCli(args, { input } = {}) {
  return spawnSync(process.execPath, [entry, ...args], {
    cwd: root,
    encoding: 'utf8',
    input,
    timeout: 30000,
  });
}

function parseJsonLines(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line));
}

describe('CLI check / report', () => {
  test('check 输出内置资料摘要', () => {
    const got = runCli(['check', casePath]);
    assert.equal(got.status, 0, got.stderr);
    const out = JSON.parse(got.stdout);
    assert.equal(out.ok, true);
    assert.deepEqual(out.parts, ['P', 'Q']);
    assert.deepEqual(out.mounts, ['m1', 'm2', 'mQ']);
    assert.equal(out.historyEvents, 4);
  });

  test('report --json 给出四会话与关键裁决', () => {
    const got = runCli(['report', casePath, '--json']);
    assert.equal(got.status, 0, got.stderr);
    const report = JSON.parse(got.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.sessions.length, 4);
    const f = report.facts;
    assert.deepEqual(f.P.historyThicknessInterval, [9, 11]);
    assert.equal(f.P.originalCut.allowed, false);
    assert.equal(f.P.guardBlockedBeforeStop, true);
    assert.equal(f.P.roughEligibleAfterPickup, true);
    assert.equal(f.P.fineEligibleAfterPickup, false);
    assert.equal(f.P.ledgerLossAfterDuplicate, 2);
    assert.deepEqual(f.Q.feasibleCutDepthToRough, [1, 4]);
  });

  test('demo 中文文本包含操作员关心的结论', () => {
    const got = runCli(['demo', casePath]);
    assert.equal(got.status, 0, got.stderr);
    assert.match(got.stdout, /模拟抛光台联调系统/);
    assert.match(got.stdout, /STOP_SEEN_REQUIRED/);
    assert.match(got.stdout, /RECEIPT_DUPLICATE_LOSS/);
    assert.match(got.stdout, /m2#1/);
    assert.match(got.stdout, /粗件交付机会/);
    // 折行后的区间不应被拆成坏 token
    assert.doesNotMatch(got.stdout, /\[1, 3\s*\n\s*\]/);
  });

  test('未知命令以非零退出并给出中文错误', () => {
    const got = runCli(['frobnicate']);
    assert.notEqual(got.status, 0);
    assert.match(got.stderr, /未知命令/);
  });
});

describe('CLI once 单事件办理', () => {
  test('回放 history 后应用 stopSeen，返回结果与快照', () => {
    const event = JSON.stringify(['stopSeen', 'cmd1', 'm1', 5]);
    const got = runCli(['once', casePath, event]);
    assert.equal(got.status, 0, got.stderr);
    const out = JSON.parse(got.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.result.code, 'STOP_SEEN_RECORDED');
    assert.equal(out.snapshot.machine.status, 'stopped');
    assert.equal(out.snapshot.commands.cmd1.stop.position, 5);
  });

  test('once 应用非法事件时输出结构化错误并退出 1', () => {
    const got = runCli(['once', casePath, JSON.stringify(['probe', 'x', 'P', '[bad]'])]);
    assert.equal(got.status, 1);
    const out = JSON.parse(got.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, 'EVENT_FORMAT');
  });

  test('once 支持 @文件 事件参数', async () => {
    const { writeFile, rm } = await import('node:fs/promises');
    const tmp = join(root, '.tmp-event.json');
    try {
      await writeFile(tmp, JSON.stringify(['pickup', 'P', 'rough', 8]), 'utf8');
      const got = runCli(['once', casePath, '@' + tmp]);
      assert.equal(got.status, 0, got.stderr);
      const out = JSON.parse(got.stdout);
      assert.equal(out.result.code, 'PICKUP_RECORDED');
      assert.equal(out.result.data.routing.recommendedRoute, 'rough');
    } finally {
      await rm(tmp, { force: true });
    }
  });
});

describe('CLI session NDJSON 反复办理', () => {
  test('逐行命令：事件→转序→路由→走查→坏命令不中断会话', () => {
    const lines = [
      JSON.stringify({ cmd: 'ping' }),
      JSON.stringify({ cmd: 'event', event: ['stopSeen', 'cmd1', 'm1', 5] }),
      JSON.stringify({ cmd: 'event', event: ['loss', 'cmd1', 'm1', 2, 4] }),
      JSON.stringify({ cmd: 'action', action: 'transfer', part: 'P' }),
      JSON.stringify({ cmd: 'action', action: 'routing', part: 'P' }),
      JSON.stringify({ cmd: 'event', event: ['pickup', 'P', 'rough', 8] }),
      JSON.stringify({ cmd: 'event', event: ['loss', 'cmd1', 'm1', 2, 4] }),
      JSON.stringify({ cmd: 'event', event: ['not-a-real-event'] }),
      JSON.stringify({ cmd: 'walkthrough' }),
    ].join('\n') + '\n';

    const got = runCli(['session', casePath], { input: lines });
    assert.equal(got.status, 0, got.stderr);
    const responses = parseJsonLines(got.stdout);
    assert.equal(responses[0].ready, true);
    const byCmd = (cmd) => responses.filter((r) => r.cmd === cmd);
    assert.equal(responses[1].pong, true);

    const stopResp = responses.find((r) => r.result?.code === 'STOP_SEEN_RECORDED');
    assert.ok(stopResp);

    const transfer = responses.find((r) => r.action === 'transfer');
    assert.equal(transfer.ok, true);
    assert.equal(transfer.data.code, 'TRANSFER_ISSUED');

    const routing = responses.find((r) => r.action === 'routing');
    assert.equal(routing.data.partId, 'P');
    // 此时 loss 已把确认厚度推导为 10（∈ rough [8,10]），但 B 面闸门不过精磨 → rough
    assert.equal(routing.data.recommendedRoute, 'rough');

    const dup = responses.find((r) => r.result?.code === 'RECEIPT_DUPLICATE_LOSS');
    assert.ok(dup, '应识别重复旧回执');
    assert.equal(dup.result.data.ledgerLossAfter, 2);

    const bad = responses.find((r) => r.ok === false && r.error?.code === 'EVENT_FORMAT');
    assert.ok(bad, '坏事件返回结构化错误');

    const walk = responses.find((r) => r.cmd === 'walkthrough');
    assert.equal(walk.report.sessions.length, 4);

    // 会话在坏命令后仍处理了最后的 walkthrough
    assert.ok(byCmd('walkthrough').length === 1);
  });

  test('session 支持 load 新板规格后办理', () => {
    const newCase = {
      name: 'ndjson-new-board',
      parts: { Z: { stock: 10, stockMin: 6, rough: [6, 9], fine: [7, 8] } },
      mounts: { mZ: { part: 'Z', face: 'A' } },
      history: [],
      stopProtocol: { stopDrainNeeds: 'stopSeen', safeWhileRunning: false },
    };
    const lines = [
      JSON.stringify({ cmd: 'load', case: newCase }),
      JSON.stringify({ cmd: 'event', event: ['probe', 'z1', 'Z', [7, 9]] }),
      JSON.stringify({ cmd: 'action', action: 'recommend', part: 'Z', mountId: 'mZ' }),
    ].join('\n') + '\n';
    const got = runCli(['session'], { input: lines }); // 不传 case → 内置；随后 load 覆盖
    assert.equal(got.status, 0, got.stderr);
    const responses = parseJsonLines(got.stdout);
    const loaded = responses.find((r) => r.cmd === 'load');
    assert.deepEqual(loaded.parts, ['Z']);
    const rec = responses.find((r) => r.action === 'recommend');
    // 信念 [7,9] 对粗件 [6,9]：d∈[0,1]；对精磨 [7,8]：d∈[1,0] 无解
    assert.deepEqual(rec.data.gradeRanges.rough.guaranteedDepth, [0, 1]);
    assert.equal(rec.data.gradeRanges.fine.guaranteedDepth, null);
  });
});
