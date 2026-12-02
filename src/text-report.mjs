// 把走查 JSON 报告渲染成值班员可读的中文终端文本。

import { fmt, fmtInterval } from './interval.mjs';

function line(char = '─', n = 72) {
  return char.repeat(n);
}

function displayWidth(chunk) {
  let width = 0;
  for (const ch of String(chunk)) width += /[一-鿿　-〿＀-￯]/.test(ch) ? 2 : 1;
  return width;
}

/**
 * 按显示列折行（中文/全角占 2 列），并把区间、引号串、单词作为不可拆 token，
 * 避免把 [1, 3] 这类读数从中间折断。
 */
function wrap(text, maxCols = 76) {
  const lines = [];
  for (const paragraph of String(text).split('\n')) {
    const tokens = paragraph.match(/\[[^\]]*\]|"[^"]*"|'[^']*'|@[^\s]+|[A-Za-z0-9_.\-:]+|\s+|./gsu) ?? [paragraph];
    let line = '';
    let width = 0;
    const pushLine = () => { lines.push(line.trimEnd()); line = ''; width = 0; };
    for (const token of tokens) {
      const w = displayWidth(token);
      if (/\s/.test(token)) {
        if (width + w > maxCols) pushLine();
        else { line += token; width += w; }
        continue;
      }
      if (width + w > maxCols && line) pushLine();
      if (w > maxCols) {
        // 超长原子（极少）：硬切
        for (const ch of token) {
          const cw = displayWidth(ch);
          if (width + cw > maxCols) pushLine();
          line += ch;
          width += cw;
        }
      } else {
        line += token;
        width += w;
      }
    }
    if (line.trim()) lines.push(line.trimEnd());
  }
  return lines;
}

function renderStep(step, indent = '  ') {
  const mark = step.ok ? (step.duplicate ? '⟳' : '✓') : '✗';
  const head = `${indent}${mark} [${step.code}] ${step.label}`;
  const out = [head];
  if (step.message) {
    for (const sentence of wrap(step.message, 72)) out.push(`${indent}    ${sentence}`);
  }
  // planCut 等决策动作携带逐条建议
  const advice = step.data?.advice;
  if (Array.isArray(advice)) {
    for (const item of advice) for (const sentence of wrap('· ' + item, 72)) out.push(`${indent}    ${sentence}`);
  }
  if (!step.ok && step.details?.safety) {
    const blocking = step.details.safety.blockingCommands ?? [];
    if (blocking.length) {
      out.push(`${indent}    联锁明细：缺少 stopSeen 的命令 ${blocking.map((c) => c.id).join('、')}`);
    }
  }
  return out.join('\n');
}

function renderRouting(title, routing) {
  if (!routing) return [];
  const out = [`  · ${title}：`];
  for (const grade of ['fine', 'rough', 'edge']) {
    const g = routing.grades?.[grade];
    if (!g?.offered) continue;
    const ev = g.evaluation;
    out.push(
      `      - ${grade === 'fine' ? '精磨 fine' : grade === 'rough' ? '粗件 rough' : '边口 edge'} 制式 ${fmtInterval(g.spec)} u → ${ev.status}` +
        `${ev.boundary ? `（端点边界，${ev.side === 'lower' ? '下限' : '上限'}包含）` : ''}`,
    );
  }
  if (routing.faceGate?.required) {
    out.push(`      - 每面工序闸门：${routing.faceGate.pass ? '全部足够' : '未全部足够'}`);
    for (const row of routing.faceGate.faces ?? []) {
      out.push(
        `          · ${row.face}面：${row.sufficient ? '足够' : '不足'}（去料 ${fmt(row.lossTotal)} u${row.target ? ` / 目标 ${fmtInterval(row.target)}` : ''}；停稳=${row.hasStop}）`,
      );
      for (const reason of row.reasons ?? []) out.push(`              - ${reason}`);
    }
  }
  out.push(`      - 判定：精磨=${routing.eligible.fine}，粗件=${routing.eligible.rough}，推荐路由=${routing.recommendedRoute}`);
  for (const reason of routing.reasons ?? []) out.push(`      - 依据：${reason}`);
  return out;
}

export function renderTextReport(report) {
  const out = [];
  out.push(line('═'));
  out.push(`  光学教学工厂 · 模拟抛光台联调系统`);
  out.push(`  资料：${report.case?.name ?? 'inputs/case.json（内置情景资料）'}${report.case?.version ? ` v${report.case.version}` : ''}　生成时间：${report.generatedAt ?? ''}`);
  out.push(line('═'));

  out.push('\n【关键结论】');
  for (const c of report.conclusions ?? []) {
    out.push(`  ◆ [${c.code}]`);
    for (const s of wrap(c.text, 70)) out.push(`    ${s}`);
  }

  for (const session of report.sessions ?? []) {
    out.push('');
    out.push(line());
    out.push(`【${session.title}】`);
    for (const s of wrap(session.goal ?? '', 70)) out.push(`  ${s}`);
    out.push('');
    for (const step of session.steps ?? []) out.push(renderStep(step));

    if (session.routing) {
      out.push('');
      out.push(...renderRouting('制式/资格查询', session.routing));
    }
    if (session.recommendB || session.recommendQ) {
      const rec = session.recommendB ?? session.recommendQ;
      out.push('');
      out.push(`  · 切深推荐（${rec.face ?? ''} 面 / ${rec.mountId ?? '-'}）：${rec.message ?? ''}`);
      for (const [grade, r] of Object.entries(rec.gradeRanges ?? {})) {
        out.push(
          `      - ${grade} ${fmtInterval(r.spec)}：保证切深 ${r.guaranteedDepth ? fmtInterval(r.guaranteedDepth) : '无'}` +
            `${r.withinFaceTarget ? `；与面目标带交集 ${fmtInterval(r.withinFaceTarget)}` : ''}`,
        );
      }
      out.push(`      - 对 stockMin 的保守切深上限：${fmt(rec.maxSafeDepthAgainstStockMin)} u`);
    }
    if (session.diagnosis?.incidentCut) {
      out.push('');
      out.push('  · 盲目重切风险：');
      for (const cut of session.diagnosis.incidentCut) {
        out.push(
          `      - ${cut.label}：depth=${fmt(cut.depth)} u，最坏终厚=${fmt(cut.worstFinalThickness)} u，` +
            `stockMin 安全=${cut.stockMinSafe}，最大安全切深=${fmt(cut.maxSafeDepth)} u`,
        );
      }
    }
  }

  out.push('');
  out.push(line('═'));
  out.push('  办理方式：node polish.mjs report --json ｜ node polish.mjs session（NDJSON）｜ node polish.mjs once <case> <事件元组>');
  out.push(line('═'));
  return out.join('\n');
}
