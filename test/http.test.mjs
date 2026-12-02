import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/http.mjs';

const caseData = JSON.parse(
  await readFile(new URL('../inputs/case.json', import.meta.url), 'utf8'),
);

describe('HTTP 联调网关', () => {
  let server;
  after(async () => {
    if (server) await server.close();
  });

  test('health / events / actions / routing 全链路', async () => {
    server = await startServer(caseData, { port: 0, host: '127.0.0.1' });
    const base = server.url;

    const health = await fetch(base + '/health').then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.name, 'custom-case'); // 内置 case 无 name 字段

    // history 已回放：直接查 P 路由（区间信念，粗件仅 possible）
    const diag = await fetch(base + '/diagnose/P').then((r) => r.json());
    assert.equal(diag.ok, true);
    assert.deepEqual(diag.diagnosis.parts[0].thickness.interval, [9, 11]);

    // 未停稳时转序 → 409
    const blocked = await fetch(base + '/actions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'transfer', part: 'P' }),
    });
    assert.equal(blocked.status, 409);
    const blockedBody = await blocked.json();
    assert.equal(blockedBody.error.code, 'STOP_SEEN_REQUIRED');

    // 上报 stopSeen
    const evStop = await fetch(base + '/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(['stopSeen', 'cmd1', 'm1', 5]),
    }).then((r) => r.json());
    assert.equal(evStop.results[0].code, 'STOP_SEEN_RECORDED');

    // 转序
    const tr = await fetch(base + '/actions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'transfer', part: 'P' }),
    }).then((r) => r.json());
    assert.equal(tr.ok, true);
    assert.equal(tr.data.code, 'TRANSFER_ISSUED');

    // 下站取料 + 旧回执重达
    const events = await fetch(base + '/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        events: [
          ['pickup', 'P', 'rough', 8],
          ['loss', 'cmd1', 'm1', 2, 4],
          ['loss', 'cmd1', 'm1', 2, 4],
        ],
      }),
    }).then((r) => r.json());
    assert.equal(events.count, 3);
    assert.equal(events.results[0].code, 'PICKUP_RECORDED');
    assert.equal(events.results[1].code, 'LOSS_APPLIED');
    assert.equal(events.results[2].duplicate, true);

    const routing = await fetch(base + '/routing/P').then((r) => r.json());
    assert.equal(routing.routing.recommendedRoute, 'rough');
    assert.equal(routing.routing.eligible.fine, false);
    assert.equal(server.getSim().parts.get('P').ledgerLoss, 2);

    // 404 与坏 JSON
    const notFound = await fetch(base + '/nope');
    assert.equal(notFound.status, 404);
    const bad = await fetch(base + '/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(bad.status, 400);
  });
});
