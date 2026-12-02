# 抛光台余量约束与工件转序 · 模拟联调系统

面向小型光学教学工厂的 Node.js 22 零依赖模拟抛光台联调系统。它把“网关丢失最后一段进给回报”后的余量不确定性、同一块板两面共享总厚度标准、换夹具/翻面后的报数参考帧、停机与转序安全联锁、旧回执重达幂等、粗件/精磨制式路由，做成一个**可被操作者与外部网关反复驱动**的事件溯源引擎，并附带中文走查报告、NDJSON 会话、HTTP 网关和完整测试。

内置情景资料为 [`inputs/case.json`](inputs/case.json)（只含文件与外层 JSON 检查的资料入口仍是 [`inspect-inputs.mjs`](inspect-inputs.mjs)，本系统不修改该资料）。

---

## 1. 业务规则（系统的判定依据）

1. **“加工暂停 / ACK”不等于余量还在。** `feedAck` 只表示设备收到进给请求；`linkLost` 表示最后一段回报丢失。在收到 `stopSeen`（设备实测停稳）与 `loss` 去料回执之前，机器运动与实际去料量都按“未证实/保守”处理。
2. **粗测区间收窄可能余量。** `probe` 报的是**整个板件**的厚度闭区间（端点包含）。P 的粗测 `[9,11]` 对 `stock=12` 反推已去料 `[1,3]`，与 `operation.possibleLoss=[1,3]` 一致；相对 `stockMin=8` 的两面共享余量只有 `[1,3]`。
3. **不能按原计划盲目补一刀。** 原计划 `attempted=3` 在最坏情况下把 P 切到 `12-3(可能已磨)-3(再切)=6 < stockMin=8`；当前区间信念下保守最大安全切深只有 `9-8=1`。`retry=2` 同样不安全（最坏终厚 7）。
4. **两面共同消费一个总厚度标准。** `stockMin` 约束 A、B 两面的全部去料之和，绝不按面重复分配余量。A 面（m1）已去料 2 u 后，B 面（m2）的切深上限是 `10-8=2`；若还要保住精磨下限 9，则 B 面只能切 `≤1`，正好落在 B 目标带 `[1,2]` 的下沿。
5. **报数必须说明“哪个面、哪个参考帧、哪个单位”。** 所有数值都是合成长度单位 `u`，但分三个帧，帧间不能直接相减：
   - `plate-thickness`（整板厚度帧）：`stock/stockMin/rough/fine`、`probe` 区间、`loss.removed`、`pickup.thickness`；
   - `machine-travel`（机床行程帧）：`loss.travel`（如 4）、`stopSeen` 位置（如 5）——是轴位置读数，不是去料量；
   - `face-local`（单面工装基准帧）：`probeFace` 区间（如 B 面 `[0,1]`）与 `mount.datum` / `probeFace.install`（如基准 7）——相对当前工装代安装标记，**不是整板厚度**。
6. **换夹具/翻面后不能用显示零位推断丢料。** `mount` 事件会为该工装打开新的“工装代”（如 `m2#1`，基准 7）；旧代 `m1#1` 的去料仍保留在整板台账中，新代的面内读数只更新该面工序状态，不增减整板厚度。
7. **平面与边口/面各有制式。** 平面厚度制式是 `parts.<P>.rough/fine`（整板区间）；面/边口制式是 `operation.faceTargets` 或工件自带 `faceTargets`（每面去料带），并由 `probeFace` 面帧读数辅助判定。两套制式分开评估。
8. **宽制式保留交付机会。** 下站 `pickup` 现场确认 P 厚度为 8，恰为粗件 `[8,10]` 下限与 `stockMin`（端点包含）→ 粗件合格、保留交付；精磨 `[9,10]` 不达标，且 `fineBothFaces=true` 要求 B 面工序状态足够（当时尚无 m2 的 loss/stop）→ 精磨不成立。
9. **安全联锁先于实物交接。** `stopProtocol.stopDrainNeeds="stopSeen"`、`safeWhileRunning=false`：没有覆盖该工件全部命令的 `stopSeen` 时，`transfer` 动作抛 `STOP_SEEN_REQUIRED`，防止机器还在运动时另一方取走工件。
10. **旧回执幂等。** 转序后同一 `loss` 元组重达（`control.duplicate` 与 `inputs.last` 完全相同）被识别为 `RECEIPT_DUPLICATE_LOSS`：系统解释它是 `cmd1/m1 → m1#1 → P/A` 的原始切削事实（去料 2 u），台账只扣一次，不重新扣可用厚度。
11. **工件之间状态隔离。** P 的断线、转序、联锁不影响 Q；Q 的粗测 `[12,13]` 可独立规划：保证落入 Q 粗件 `[8,12]` 的切深范围是 `[1,4]`，Q 可继续办理。

---

## 2. 事件元组线协议

事件一律是 JSON 数组元组（位置即协议）。引擎对每条事件做校验、登记序号、幂等去重并返回结构化结果。

| 事件 | 元组形状 | 参考帧 / 含义 |
| --- | --- | --- |
| `offerFine` | `["offerFine", part, ref?]` | 精磨工序邀约，不产生去料 |
| `feedAck` | `["feedAck", cmdId, mountId, requested, ackRef?]` | 命令被接收；`requested` 为请求去料意图（厚度单位），ACK ≠ 完工 |
| `linkLost` | `["linkLost", cmdId, segment?]` | 网关丢失某段回报，运动/去料状态保守未证实 |
| `probe` | `["probe", probeId, part, [lo,hi], install?]` | 整板厚度闭区间；`install` 仅探头安装溯源 |
| `probeFace` | `["probeFace", part, mountId, face, [lo,hi], install?]` | 单面工装基准帧读数；面别必须与工装登记一致 |
| `stopSeen` | `["stopSeen", cmdId, mountId, travelPos?]` | 设备实测停稳；`travelPos` 为机床行程帧 |
| `loss` | `["loss", cmdId, mountId, removed, travel?]` | 当前工装代已发生去料（整板帧，入账一次）；`travel` 为行程帧 |
| `pickup` | `["pickup", part, route, thickness]` | 后站实接与现场确认厚度，驱动下站制式判定 |
| `mount` | `["mount", part, mountId, datum?]` | 装夹/翻面登记，打开新工装代与新基准零位 |

幂等键为元组的规范化 JSON：**完全相同的回执重复到达只解释、不改账**；同一 `cmdId` 出现不同 `removed` 的 `loss` 会报 `LOSS_CONFLICT`，要求现场核查。

### 资料对象（case）结构

```jsonc
{
  "parts": {
    "P": {
      "stock": 12,            // 原始整板厚度
      "stockMin": 8,          // 两面共同消费的总厚度下限（端点包含）
      "rough": [8, 10],       // 粗件平面制式（可选）
      "fine": [9, 10],        // 精磨平面制式（可选）
      "edge": [..],           // 可选：其他平面/边口区间制式
      "faceTargets": { "A": [1, 3], "B": [1, 2] }, // 可选：每面去料带
      "fineBothFaces": true   // 可选：覆盖 operation.fineBothFaces
    }
  },
  "mounts": { "m1": { "part": "P", "face": "A" } },
  "history": [ /* 启动时回放的事件元组 */ ],
  "operation": {
    "attempted": 3, "possibleLoss": [1, 3],
    "fineBothFaces": true, "retry": 2,
    "faceTargets": { "A": [1, 3], "B": [1, 2] }
  },
  "inputs": { /* 重连后可注入的合成读数：freshProbe/stop/last/freshPart/faceB */ },
  "control": { /* 控制回执：pickup/duplicate/rollover */ },
  "stopProtocol": { "stopDrainNeeds": "stopSeen", "safeWhileRunning": false }
}
```

`examples/custom-board.json` 是另一块全新规格 R7 的完整资料，可直接用于反复办理演练。

---

## 3. 内置情景的标准走查结果

`runWalkthrough` 用四个**相互独立**的引擎会话覆盖全部事件与两条操作员分支：

| 会话 | 路径 | 关键裁决 |
| --- | --- | --- |
| `incident-diagnosis` | 回放 history | 厚度信念 `[9,11]`、可能去料 `[1,3]`、共享余量 `[1,3]`；无 stop 时转序被 `STOP_SEEN_REQUIRED` 拦截；原计划 3 u 最坏终厚 6（不安全），retry 2 → 7（不安全），最大安全切深 1 |
| `remeasure-continue` | stop → fine1 `[10,10]` → late loss(2/4) → rollover `m2#1@7` → faceB `[0,1]@7` | 补测与 loss 互证（12−2=10）；翻面后面帧读数不污染整板；A 面工序足够、B 面不足；B 面保精磨切深交集 `[1,1]`，保粗件交集 `[1,2]`；当前精磨资格 false、粗件 true |
| `transfer-rough` | stop → 首次 loss → 转序 `TR-P-001` → pickup(P,rough,8) → 重复 loss | 转序安全放行；8 落在粗件下限（边界包含）→ 推荐 `rough`、精磨 false；重复回执 `RECEIPT_DUPLICATE_LOSS`，累计去料保持 2 |
| `independent-Q` | 注入 roughQ `[12,13]` | Q 状态/台账独立；粗件状态 `possible`；保证落入 `[8,12]` 的切深 `[1,4]`；Q 可独立转序 |

运行 `node polish.mjs report` 可看到完整中文分步报告；`node polish.mjs report --json` 输出机器可读报告（含 `facts`、`conclusions`、每会话 `steps` 与快照）。

---

## 4. 本地运行

要求 Node.js 22.x（环境已锁定，无外部依赖）。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs          # 原有资料入口检查：inputs 目录与字节数
npm test                         # node --test：资料检查 + 引擎/走查/CLI/HTTP 共 28 项测试
node polish.mjs check             # 校验内置 case 并回放 history
node polish.mjs report            # 中文标准走查报告（终端）
node polish.mjs report --json     # 完整 JSON 报告
node polish.mjs demo              # 同 report 中文文本
```

也可以指定任意新资料：

```sh
node polish.mjs check examples/custom-board.json
node polish.mjs report examples/custom-board.json --json --out /tmp/r7.json
node polish.mjs demo examples/custom-board.json
```

---

## 5. CLI：值班员反复办理

### 5.1 单事件办理 `once`

回放资料的 `history`，再应用一条事件，输出 `{ok, result, snapshot}`：

```sh
node polish.mjs once inputs/case.json '["stopSeen","cmd1","m1",5]'
node polish.mjs once inputs/case.json '@examples/one-event.json'
printf '["pickup","P","rough",8]' | node polish.mjs once inputs/case.json -
```

事件参数可以是内联元组 JSON、`@文件` 或 `-`（stdin）。非法事件输出 `{ok:false,error:{code:"EVENT_FORMAT",...}}` 并以退出码 1 结束。

### 5.2 NDJSON 会话 `session`（推荐给网关/自动化）

```sh
node polish.mjs session inputs/case.json < examples/session-builtin.ndjson
node polish.mjs session examples/custom-board.json < examples/session-custom.ndjson
```

stdin 每行一个命令，stdout 每行一个 JSON 响应（首行为 `ready` 信封），**严格按请求顺序响应**；命令可带 `id`，响应原样回显。支持的命令：

```jsonc
{"cmd":"ping"}
{"cmd":"reset"}                                  // 用当前资料重建引擎（回放 history）
{"cmd":"load","case":{ /* 全新板规格资料 */ }}    // 运行中切换到新资料
{"cmd":"loadFile","path":"examples/custom-board.json"}
{"cmd":"event","event":["stopSeen","cmd1","m1",5]}
{"cmd":"events","events":[["probe","p","P",[9,11]], ["loss","c","m1",2,4]]}
{"cmd":"action","action":"transfer","part":"P"}
{"cmd":"action","action":"plan","part":"P","depth":1,"mountId":"m2"}
{"cmd":"action","action":"recommend","part":"P","mountId":"m2"}
{"cmd":"action","action":"routing","part":"P"}
{"cmd":"action","action":"diagnose","part":"P"}
{"cmd":"action","action":"snapshot"}
{"cmd":"walkthrough"}                            // 运行四条标准走查
```

安全拦截、格式错误等返回 `{"ok":false,"error":{"code":"STOP_SEEN_REQUIRED",...}}`，会话不中断，可继续办理后续命令。`examples/session-custom.ndjson` 演示了新规格 R7 上“补测→推荐→命令→转序被拦→停稳→转序→取料→精磨判定→旧回执重复”的完整循环。

### 5.3 HTTP 联调网关 `serve`

```sh
node polish.mjs serve inputs/case.json --port 4123
```

路由（零依赖 `node:http`）：

| 方法路径 | 说明 |
| --- | --- |
| `GET /health` | 健康检查 |
| `GET /state[?part=P]` | 完整快照或单工件视图 |
| `GET /diagnose[?part=P]` / `GET /diagnose/:part` | 事故诊断（区间、风险切深、联锁、路由） |
| `GET /routing/:part` | 制式与精磨资格判定 |
| `POST /events` | body 为元组数组、`{"event":[...]}` 或 `{"events":[...]}` |
| `POST /actions` | `{action:"transfer"|"plan"|"recommend"|"routing"|"diagnose"|"snapshot", part, ...}` |
| `POST /reset` | 用同一资料重建会话 |

示例：

```sh
curl -s localhost:4123/events -d '["stopSeen","cmd1","m1",5]' -H 'content-type: application/json'
curl -s localhost:4123/actions -d '{"action":"transfer","part":"P"}' -H 'content-type: application/json'
curl -s localhost:4123/routing/P
```

联锁冲突返回 HTTP 409（`STOP_SEEN_REQUIRED` / `PART_ALREADY_RECEIVED`），参数错误 400，未找到路由 404。

---

## 6. 库 API

```js
import {
  loadCaseFile,        // 读取并外层校验 case.json
  createSimulation,    // new PolishSimulation(caseData) + 回放 history
  runWalkthrough,      // 四条标准会话报告（纯 JSON 安全）
  renderTextReport,    // 报告 → 中文终端文本
  processCase, applyOne, operatorReport, // 便捷门面
  feasibleDepthRange, evaluateSpec,      // 区间算术
  startServer,         // HTTP 网关
} from './index.mjs'; // 或 './src/index.mjs'

const data = await loadCaseFile('inputs/case.json');
const sim = createSimulation(data);

sim.applyTuple(['stopSeen', 'cmd1', 'm1', 5]);
const decision = sim.planCut('P', { depth: 1, mountId: 'm2' });
const routing = sim.checkRouting('P');
const safety = sim.motionSafety('P');
// 转序在缺 stopSeen 时抛 SafetyError（code=STOP_SEEN_REQUIRED）
const transfer = sim.transferToRough('P');
const report = runWalkthrough(data);
console.log(renderTextReport(report));
```

关键返回结构：

- `applyTuple` 结果：`{ok, seq, kind, duplicate, code, message, detail, partId, data}`；重复回执 `duplicate:true`、`code:"RECEIPT_DUPLICATE_LOSS"`。
- `checkRouting(part)`：`{thickness:{confirmed,interval,used,basis}, grades:{rough/fine/edge:{spec,evaluation}}, faceGate:{pass,faces[]}, eligible:{fine,rough}, recommendedRoute:"fine"|"rough"|"hold", reasons[]}`。
- `planCut`：`{allowed, codes, predictedInterval, stockMinCheck, gradeChecks, faceTarget, advice[]}`；`recommendNextCut` 给出各制式保证切深与面目标带交集。
- `snapshot()`：完整 JSON 安全状态（工件台账、工装代、面状态、命令、转序单、告警、日志）。

错误类型（`src/errors.mjs`）均带稳定 `code`：`EVENT_FORMAT`、`CASE_FORMAT`、`MOUNT_UNKNOWN`、`COMMAND_UNKNOWN`、`STOP_SEEN_REQUIRED`、`PART_ALREADY_RECEIVED`、`LOSS_CONFLICT` 等。

---

## 7. 测试

```sh
npm test
```

`node --test` 会同时运行根目录资料检查与 `test/` 下的套件：

- `inspect-inputs.test.mjs`：原有资料入口测试（保持不变）；
- `test/engine.test.mjs`：区间算术、事件协议与帧标注、事故回放、联锁、盲目重切量化、补测/翻面分支、粗件转序与幂等、Q 独立性、新规格全链路、走查事实；
- `test/cli.test.mjs`：`check/report/demo/once/session` 子进程与 NDJSON 顺序/错误恢复；
- `test/http.test.mjs`：HTTP 网关事件、联锁 409、取料、重复回执与 404/400。

---

## 8. 目录结构

```
polish-remaining-stock-routing/
├── inputs/case.json            # 离线情景资料（由任务提供，勿动）
├── inspect-inputs.mjs         # 原有资料入口检查
├── inspect-inputs.test.mjs    # 原有资料检查测试
├── polish.mjs                 # CLI：check/report/demo/once/session/serve
├── index.mjs                  # 包主入口（re-export src/index.mjs）
├── src/
│   ├── interval.mjs           # 闭区间算术、制式评估、可行切深
│   ├── errors.mjs             # 带 code 的领域错误
│   ├── events.mjs            # 事件元组解析、校验、帧标注、中文说明
│   ├── engine.mjs            # PolishSimulation 事件溯源引擎与决策
│   ├── walkthrough.mjs       # 四条标准会话编排与关键事实/结论
│   ├── text-report.mjs       # 中文终端报告渲染
│   ├── load-case.mjs        # 资料文件加载
│   ├── http.mjs              # 零依赖 HTTP 联调网关
│   ├── facade.mjs            # processCase/applyOne/operatorReport
│   └── index.mjs             # 库 barrel
├── examples/
│   ├── custom-board.json          # 新板规格 R7 资料
│   ├── session-custom.ndjson      # R7 反复办理脚本
│   └── session-builtin.ndjson     # 内置 P/Q 办理脚本
└── test/                      # 引擎 / CLI / HTTP 测试
```

系统只使用 Node.js 内置模块，无第三方依赖，可完全离线运行。
