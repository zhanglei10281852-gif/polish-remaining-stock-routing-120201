#!/usr/bin/env node
// 抛光台模拟联调系统 · 命令行入口。
//
// 用法：
//   node polish.mjs help
//   node polish.mjs check [case.json]
//   node polish.mjs report [case.json] [--json] [--out report.json]
//   node polish.mjs demo  [case.json]
//   node polish.mjs once  [case.json] <事件元组JSON|@文件|->
//   node polish.mjs session [case.json]        # 从 stdin 读 NDJSON 命令，逐行回 JSON
//   node polish.mjs serve [case.json] [--port 0]
//
// 零外部依赖，仅使用 Node.js 22 内置模块。

import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCaseFile, bundledCasePath } from './src/load-case.mjs';
import { createSimulation, PolishSimulation } from './src/engine.mjs';
import { runWalkthrough } from './src/walkthrough.mjs';
import { renderTextReport } from './src/text-report.mjs';
import { startServer } from './src/http.mjs';
import { coerceEvent } from './src/events.mjs';

const ENTRY = fileURLToPath(import.meta.url);

const HELP = `
抛光台模拟联调系统（polish-remaining-stock-routing）

职责：把“丢失最后一段进给回报后的余量不确定性、两面共享总厚度标准、
换夹具/翻面的参考帧、停机与转序安全联锁、旧回执幂等、粗件/精磨制式路由”
做成可反复办理的 Node.js 系统。所有长度为合成长度单位 u。

命令：
  check [case.json]                 校验资料并回放 history，输出结构摘要
  report [case.json] [--json]       运行四条标准走查；默认中文文本，--json 输出完整报告
  demo [case.json]                  等同 report 的中文文本模式
  once [case.json] <事件>           回放 history 后应用一条事件；事件为元组 JSON、@文件 或 -（stdin）
  session [case.json]               NDJSON 会话：每行一个命令，每行一个 JSON 响应
  serve [case.json] [--port N]      启动零依赖 HTTP 联调网关（默认 127.0.0.1 随机端口）
  help                              显示本帮助

NDJSON 命令示例：
  {"cmd":"event","event":["stopSeen","cmd1","m1",5]}
  {"cmd":"action","action":"transfer","part":"P"}
  {"cmd":"action","action":"routing","part":"P"}
  {"cmd":"action","action":"plan","part":"P","depth":1,"mountId":"m2"}
  {"cmd":"load","case":{...新板规格...}}
  {"cmd":"walkthrough"}
  {"cmd":"reset"}

不传 case 路径时使用内置 inputs/case.json。
`;

function parseFlags(argv) {
  const flags = { json: false, out: null, port: null, positional: [] };
  for (const arg of argv) {
    if (arg === '--json') flags.json = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--version' || arg === '-v') flags.version = true;
    else if (arg.startsWith('--out=')) flags.out = arg.slice('--out='.length);
    else if (arg === '--out') flags._outNext = true;
    else if (arg.startsWith('--port=')) flags.port = Number(arg.slice('--port='.length));
    else if (arg === '--port') flags._portNext = true;
    else if (flags._outNext) { flags.out = arg; flags._outNext = false; }
    else if (flags._portNext) { flags.port = Number(arg); flags._portNext = false; }
    else flags.positional.push(arg);
  }
  return flags;
}

function emitJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

async function resolveCasePath(positional, index = 0) {
  return positional[index] ? resolve(positional[index]) : bundledCasePath;
}

async function cmdCheck(flags) {
  const casePath = await resolveCasePath(flags.positional, 0);
  const data = await loadCaseFile(casePath);
  const sim = createSimulation(data);
  emitJson({
    ok: true,
    casePath,
    name: sim.name,
    version: sim.version,
    parts: [...sim.parts.keys()],
    mounts: [...sim.mountDefs.keys()],
    historyEvents: (data.history ?? []).length,
    appliedSeq: sim.seq,
    warnings: sim.warnings,
  });
}

async function cmdReport(flags, { textOnly = false } = {}) {
  const casePath = await resolveCasePath(flags.positional, 0);
  const data = await loadCaseFile(casePath);
  const report = runWalkthrough(data);
  if (flags.out) {
    await writeFile(resolve(flags.out), JSON.stringify(report, null, 2), 'utf8');
  }
  if (flags.json && !textOnly) {
    emitJson(report);
  } else {
    process.stdout.write(renderTextReport(report) + '\n');
    if (flags.out) process.stdout.write(`\n完整 JSON 报告已写入：${resolve(flags.out)}\n`);
  }
  return report;
}

async function readEventArg(eventArg) {
  if (eventArg === '-') {
    return await new Promise((resolvePromise, reject) => {
      let text = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { text += chunk; });
      process.stdin.on('end', () => resolvePromise(text));
      process.stdin.on('error', reject);
    });
  }
  if (eventArg.startsWith('@')) {
    return await readFile(resolve(eventArg.slice(1)), 'utf8');
  }
  return eventArg;
}

async function cmdOnce(flags) {
  // 支持 `once <event>`（默认 case）与 `once <case> <event>`。
  let caseArg;
  let eventArg;
  if (flags.positional.length >= 2) {
    [caseArg, eventArg] = flags.positional;
  } else {
    caseArg = null;
    eventArg = flags.positional[0];
  }
  if (!eventArg) {
    throw new Error('once 需要一个事件参数：元组 JSON、@文件 或 -（从 stdin 读取）');
  }
  const casePath = caseArg ? resolve(caseArg) : bundledCasePath;
  const data = await loadCaseFile(casePath);
  const sim = createSimulation(data);
  const raw = await readEventArg(eventArg);
  const parsed = JSON.parse(raw);
  const event = coerceEvent(parsed);
  const result = sim.applyTuple(event.raw);
  emitJson({ ok: true, casePath, result, snapshot: sim.snapshot() });
}

async function handleSessionCommand(simHolder, command, caseDataProvider) {
  switch (command.cmd) {
    case 'ping':
      return { ok: true, pong: true, seq: simHolder.sim.seq };
    case 'reset': {
      simHolder.sim = createSimulation(caseDataProvider());
      return { ok: true, cmd: 'reset', seq: simHolder.sim.seq };
    }
    case 'load': {
      const data = command.case ?? (command.path ? JSON.parse(await readFile(resolve(command.path), 'utf8')) : null);
      if (!data) throw new Error('load 需要 {case:{...}} 或 {path:"..."}');
      simHolder.caseData = data;
      simHolder.sim = createSimulation(data, { replayHistory: command.replayHistory !== false });
      return { ok: true, cmd: 'load', name: simHolder.sim.name, parts: [...simHolder.sim.parts.keys()] };
    }
    case 'loadFile': {
      const data = JSON.parse(await readFile(resolve(command.path), 'utf8'));
      simHolder.caseData = data;
      simHolder.sim = createSimulation(data, { replayHistory: command.replayHistory !== false });
      return { ok: true, cmd: 'loadFile', path: command.path, name: simHolder.sim.name };
    }
    case 'event': {
      const result = simHolder.sim.applyTuple(command.event);
      return { ok: true, cmd: 'event', result };
    }
    case 'events': {
      const results = simHolder.sim.applyTuples(command.events ?? []);
      return { ok: true, cmd: 'events', count: results.length, results };
    }
    case 'action': {
      const sim = simHolder.sim;
      const { action, part } = command;
      let data;
      switch (action) {
        case 'transfer':
          data = sim.transferToRough(part, { to: command.to, route: command.route, id: command.id });
          break;
        case 'plan':
          data = sim.planCut(part, { depth: command.depth, mountId: command.mountId, face: command.face });
          break;
        case 'recommend':
          data = sim.recommendNextCut(part, command.mountId ?? null);
          break;
        case 'routing':
          data = sim.checkRouting(part);
          break;
        case 'diagnose':
          data = sim.diagnose(part ?? null);
          break;
        case 'snapshot':
          data = sim.snapshot();
          break;
        default:
          throw new Error(`未知 action：${action}`);
      }
      return { ok: true, cmd: 'action', action, data };
    }
    case 'walkthrough':
      return { ok: true, cmd: 'walkthrough', report: runWalkthrough(simHolder.caseData) };
    case 'snapshot':
      return { ok: true, cmd: 'snapshot', snapshot: simHolder.sim.snapshot() };
    default:
      throw new Error(`未知 NDJSON 命令：${command.cmd}；支持 ping/reset/load/loadFile/event/events/action/walkthrough/snapshot`);
  }
}

async function cmdSession(flags) {
  const casePath = await resolveCasePath(flags.positional, 0);
  const initialData = await loadCaseFile(casePath);
  const holder = { caseData: initialData, sim: createSimulation(initialData) };
  const rl = createInterface({ input: process.stdin, terminal: false });
  const writeLine = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  writeLine({ ok: true, ready: true, protocol: 'ndjson', casePath, name: holder.sim.name });

  // 严格按行顺序处理：每条命令 await 完成后再写响应，保证 NDJSON 响应与请求 FIFO 对应。
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let command;
    try {
      command = JSON.parse(line);
    } catch (error) {
      writeLine({ ok: false, id: null, error: { code: 'BAD_JSON', message: error.message } });
      continue;
    }
    try {
      const response = await handleSessionCommand(holder, command, () => holder.caseData);
      writeLine({ id: command.id ?? null, ...response });
    } catch (error) {
      writeLine({
        ok: false,
        id: command.id ?? null,
        cmd: command.cmd ?? null,
        error: { code: error.code ?? 'ERROR', message: error.message, details: error.details ?? null },
      });
    }
  }
}

async function cmdServe(flags) {
  const casePath = await resolveCasePath(flags.positional, 0);
  const data = await loadCaseFile(casePath);
  const port = flags.port ?? 0;
  const server = await startServer(data, { port, host: '127.0.0.1' });
  process.stdout.write(`抛光台联调 HTTP 网关已启动：${server.url}\n`);
  process.stdout.write('路由：GET /health /state /diagnose[?part=] /routing/:part；POST /events /actions /reset\n');
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const command = flags.positional.shift() ?? null;

  if (flags.version || command === 'version' || command === '--version' || command === '-v') {
    const pkg = await readFile(new URL('./package.json', import.meta.url), 'utf8').then((t) => JSON.parse(t));
    process.stdout.write(`${pkg.name} ${pkg.version}\n`);
    return;
  }
  if (flags.help || command === 'help' || command === '--help' || command === '-h' || command === null) {
    process.stdout.write(HELP.trim() + '\n');
    return;
  }

  switch (command) {
    case 'check':
      await cmdCheck(flags);
      break;
    case 'report':
      await cmdReport(flags);
      break;
    case 'demo':
      await cmdReport(flags, { textOnly: true });
      break;
    case 'once':
      await cmdOnce(flags);
      break;
    case 'session':
      await cmdSession(flags);
      break;
    case 'serve':
      await cmdServe(flags);
      break;
    default:
      throw new Error(`未知命令：${command}。运行 node ${basename(ENTRY)} help 查看用法。`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    if (process.argv.slice(2).includes('once')) {
      emitJson({ ok: false, error: { code: error.code ?? 'ERROR', message: error.message, details: error.details ?? null } });
      process.exitCode = 1;
    } else {
      console.error(`抛光台联调系统：${error.message}`);
      process.exitCode = 1;
    }
  });
}

export { main, parseFlags, HELP };
export { PolishSimulation };
