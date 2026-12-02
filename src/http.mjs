// 零依赖 HTTP 联调网关：把引擎暴露给现场网关/下站设备。
//   GET  /health
//   GET  /state[?part=P]
//   GET  /diagnose[?part=P]
//   GET  /routing/:part
//   POST /events      body: 事件元组 [...] 或 {event:[...]} 或 {events:[[...],...]}
//   POST /actions     body: {action:"transfer"|"plan"|"recommend"|"routing"|"diagnose"|"snapshot", ...}
//   POST /reset       用同一资料重建会话（回放 history）

import { createServer } from 'node:http';
import { createSimulation } from './engine.mjs';
import { DomainError } from './errors.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new DomainError('BODY_TOO_LARGE', `请求体超过 ${MAX_BODY_BYTES} 字节`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        reject(new DomainError('BAD_JSON', `请求体不是合法 JSON：${error.message}`));
      }
    });
    req.on('error', reject);
  });
}

function errorStatus(error) {
  if (error?.code === 'STOP_SEEN_REQUIRED' || error?.code === 'PART_ALREADY_RECEIVED') return 409;
  if (error instanceof DomainError) return 400;
  return 500;
}

/**
 * 创建 HTTP 请求处理器。
 * @param {() => import('./engine.mjs').PolishSimulation} getSim
 */
export function createHttpHandler(getSim) {
  return async function handler(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      const sim = getSim();

      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, name: sim.name, seq: sim.seq });
      }
      if (req.method === 'GET' && path === '/state') {
        const snapshot = sim.snapshot();
        const part = url.searchParams.get('part');
        return sendJson(res, 200, { ok: true, state: part ? snapshot.parts[part] ?? null : snapshot });
      }
      if (req.method === 'GET' && path === '/diagnose') {
        return sendJson(res, 200, { ok: true, diagnosis: sim.diagnose(url.searchParams.get('part') ?? undefined) });
      }
      const diagnoseMatch = path.match(/^\/diagnose\/([^/]+)$/);
      if (req.method === 'GET' && diagnoseMatch) {
        return sendJson(res, 200, { ok: true, diagnosis: sim.diagnose(decodeURIComponent(diagnoseMatch[1])) });
      }
      const routingMatch = path.match(/^\/routing\/([^/]+)$/);
      if (req.method === 'GET' && routingMatch) {
        return sendJson(res, 200, { ok: true, routing: sim.checkRouting(decodeURIComponent(routingMatch[1])) });
      }

      if (req.method === 'POST' && path === '/events') {
        const body = await readJsonBody(req);
        let tuples;
        if (Array.isArray(body)) tuples = [body];
        else if (Array.isArray(body.events)) tuples = body.events;
        else if (Array.isArray(body.event)) tuples = [body.event];
        else throw new DomainError('BAD_EVENTS_BODY', 'body 应为事件元组数组、{event:元组} 或 {events:元组数组}');
        const results = tuples.map((tuple) => sim.applyTuple(tuple));
        return sendJson(res, 200, { ok: true, count: results.length, results });
      }

      if (req.method === 'POST' && path === '/actions') {
        const body = await readJsonBody(req);
        const action = body.action;
        const part = body.part;
        let data;
        switch (action) {
          case 'transfer':
            data = sim.transferToRough(part, { to: body.to, route: body.route, id: body.id });
            break;
          case 'plan':
            data = sim.planCut(part, { depth: body.depth, mountId: body.mountId, face: body.face });
            break;
          case 'recommend':
            data = sim.recommendNextCut(part, body.mountId ?? null);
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
            throw new DomainError('UNKNOWN_ACTION', `未知 action：${action}；支持 transfer/plan/recommend/routing/diagnose/snapshot`);
        }
        return sendJson(res, 200, { ok: true, action, data });
      }

      if (req.method === 'POST' && path === '/reset') {
        // 由 startServer 注入的 reset 钩子处理；这里通过 getSim 的额外属性不可靠，
        // 因此 reset 在 createServer 包装层处理（见 startServer）。
        return sendJson(res, 200, { ok: true, reset: false, note: 'reset 由服务器实例提供' });
      }

      return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `无此路由：${req.method} ${path}` } });
    } catch (error) {
      return sendJson(res, errorStatus(error), {
        ok: false,
        error: { code: error.code ?? 'INTERNAL', message: error.message, details: error.details ?? null },
      });
    }
  };
}

/**
 * 启动联调 HTTP 服务。
 * @param {object} caseData 与 case.json 同构的资料
 * @param {{port?:number, host?:string}} options
 */
export function startServer(caseData, { port = 0, host = '127.0.0.1' } = {}) {
  let sim = createSimulation(caseData);
  const handler = createHttpHandler(() => sim);
  const server = createServer(async (req, res) => {
    if (req.method === 'POST' && new URL(req.url || '/', 'http://x').pathname.replace(/\/+$/, '') === '/reset') {
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        sim = createSimulation(caseData);
        return sendJson(res, 200, { ok: true, reset: true, seq: sim.seq, ...(body.keepHistory === false ? {} : {}) });
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: { code: error.code, message: error.message } });
      }
    }
    return handler(req, res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const address = server.address();
      const url = `http://${address.address}:${address.port}`;
      resolve({
        server,
        url,
        port: address.port,
        close: () => new Promise((resolveClose) => server.close(resolveClose)),
        getSim: () => sim,
      });
    });
  });
}
