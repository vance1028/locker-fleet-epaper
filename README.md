# 共享工具柜的电子纸交付与实物换格 · 本地交接服务

共享维修间把出借件装进带墨水屏的工具柜。本仓库在台架替身（`tools/bench.mjs`，
见 [设备通讯](docs/device.md)）之上，提供一套**零第三方依赖的 Node.js 22 本地交接服务**：

- 柜台用新件号现场寄存、分配格位、发起换格、办理领取；
- 同时接管三类现场证据：屏端**光学回读**、独立**托盘称重/标签**、巡检机**扫码**、门传感器与离线锁回复；
- 把“下发收到确认”“屏上真的显示”“门动过”“内件移走”分成不同可信度的事实，交叉核对；
- 老整页屏 / 新分区屏 / 冷天临时纸质屏三种指示表面分别建模；
- 历史领取当时选择的**货、屏、页、格口**冻结可查，永不被后续新图改写；
- 换格与新领取用闸门保护“已指示的领用权 + 当前实物 + 用户实际可确认的文字”；
- 中心不可达时晚班可在本地完成全流程，中心恢复后对照显示过的字、取走记录与当时有效格位对账。

## 快速开始

```bash
npm test                 # 运行全部测试（台架协议 + 领域规则 + 主线场景 + 离线/韧性/HTTP）
npm start                # 启动交接服务：进程内自带台架 + 柜台 HTTP/控制台，默认 http://127.0.0.1:8787
# 或先单独起台架，再把地址交给服务：
npm run bench            # 输出 {"controller":端口,"devices":{...}}
BENCH_ADDRESSES='<上面的 JSON>' PORT=8787 npm start
```

`npm start` 启动后打印 API 地址与台架地址；浏览器打开 `http://127.0.0.1:8787/` 是中文柜台控制台
（寄存、分配方案、换格、纸屏、领取、中心对账、状态总览）。台账默认落 `data/handover-state.json`
（已 gitignore，可用 `DATA_FILE` 改路径；测试使用内存或临时文件）。

也可以作为库装配：

```js
import { startLocalHandover } from './index.mjs';
const stack = await startLocalHandover({ port: 0 });   // 自带台架 + HTTP
await stack.service.registerIntake({ assetId: 'T1', receiptId: 'R1', size: 'tool' });
await stack.close();
```

## 目录

| 路径 | 职责 |
| --- | --- |
| `server.mjs` | CLI 入口（`npm start`），可自带台架或挂外部台架 |
| `index.mjs` | 库入口，导出全部主要模块 |
| `src/domain.mjs` | 纯领域引擎：格位/屏/授权/指示/换格/领取会话/证据闸门/历史/对账 |
| `src/service.mjs` | 服务编排：引擎 + 设备舰队 + JSON 台账 + 本地中心链路 |
| `src/devices.mjs` | 设备舰队客户端：line/binary/udp 三种分帧、请求 id 与 received 关联、history 补录、boot/gap/重连 |
| `src/wire.mjs` | 与 `docs/device.md` 一致的报文编解码 |
| `src/controller.mjs` | 台架控制端（advance/inject/isolate/connect/restart/drop-reply/requests）客户端 |
| `src/http.mjs` | 柜台 HTTP API + 内置控制台页面 |
| `src/boot.mjs` | 一键装配工厂 |
| `src/store.mjs` | 原子写 JSON 快照台账 |
| `tools/bench.mjs` | 设备/控制端台架替身（任务给定，未改协议） |
| `fixtures/station.json` | 现场参数、设备端口模式/启动代次、合成时间线 |
| `test/*.test.mjs` | 18 个测试：协议、纯规则、主线端到端、离线对账、设备韧性、HTTP |

## 柜台 HTTP API（JSON，UTF-8）

所有写接口返回结构化错误：`{ error: { code, message, details } }`；业务闸门未过返回 `409`
（如 `PICKUP_GATES_NOT_MET`、`DOUBLE_AUTHORIZATION`、`BAY_NOT_REASSIGNABLE`），参数错误返回 `400`。

| 方法 路径 | 说明 |
| --- | --- |
| `GET /api/health` `/api/state` `/api/devices` | 健康；全量可读状态（屏/格/件/回执/指示/授权/迁移/纸屏/会话/记录）；设备链路与 boot |
| `GET /api/plan?assetId=` | 分配方案：每个格口是否可放及阻断码（`LONG_BAY_REQUIRED`/`PHYSICALLY_OCCUPIED`/`ACTIVE_DIRECTION`…） |
| `POST /api/intake` | 柜台拿新件号现场寄存：`{assetId, size:'long'|'tool', weight, tags, receiptId}` |
| `POST /api/allocate` | 指定格位分配：`{assetId, receiptId, bayId, segment?}`，返回 `ready` 与 blockers |
| `POST /api/groups/plan` | 组别规划：一组（可含长格两部分）逐成员判断可否明确自助，给出 `completable/blocked/action` |
| `POST /api/directions` | 为一笔领用建立屏上指示：`{receiptId, bayId, segment?, surface:'screen'|'paper', coverId?, terminal?}`；screen 会下发 `display` 命令，paper 只登记纸页待光学核验 |
| `POST /api/covers` | 放置临时纸质屏：`{screenId, paperNumber, from, until}`（受 `temporary.canCover` 与 `cover.one` 约束） |
| `POST /api/transfers` | 换格：`{receiptId, toBay, fromBay?, terminal?}`；下发目标屏分区图 + 终端位置通知，返回闸门状态 |
| `POST /api/transfers/confirm` | 柜台登记终端实际确认新位置（等价设备 `pickup.phase:'move-received'`） |
| `POST /api/bays/:bay/unlock` `/lock` | 向离线锁下发命令（ack 带锁代次 boot，随后与 `door.lockBoot` 核对） |
| `POST /api/pickups/intent` | 建立领取会话并立即评估全部闸门 |
| `POST /api/pickups/complete` | 证据齐备后完成领取并冻结历史；可带 `waitMs` 等待异步观测 |
| `POST /api/pickups/execute` | 一步式：意图→开锁→等待新鲜证据→完成 |
| `GET /api/pickups/:receipt` | **回看**：`selected`（领取当时冻结的货/屏/页/格口）、`completed`、`moves`、`directions`、终端确认 |
| `GET /api/screens/:screen/history` | 某屏全部页版本与每次光学回读（只追加） |
| `GET /api/observations?kind=` | 原始归一化观测流 |
| `POST /api/center/status` `{online}` | 模拟中心可达/不可达（晚班本地模式） |
| `POST /api/sync` | 把本地台账 bundle 推给中心 |
| `POST /api/reconcile` `{center?}` | 对照中心快照与本地“显示过的字/取走记录/当时有效格位”，出 match/stale/conflict 报告与设备交叉核对 |
| `POST /api/bench/control` | 仅 `npm start` 自带台架时可用：透传台架控制端 `{op:'advance'|'inject'|'isolate'|'connect'|'restart'|'drop-reply'|'requests', ...}` |
| `GET /` | 中文柜台控制台 |

## 业务规则如何落地

**证据分层，互不冒充。** 设备命令的 `type:'received'` 只登记“请求被收到”（并经 history 的
`received` 补回丢确认）；屏面是否真的显示，只认 `display` 观测中 `optical:true` 且 `current`
与下发页 `pageId/digest/summary` 内容匹配。光学成功但内容是旧页 → 指示判 `stale-display`、
屏健康 `frozen`（对应“刷新确认正常、屏却冻结在旧图”）；`optical:false` → `readback-failed`、
屏健康 `cold`。门事件只作佐证，并把 `door.lockBoot` 与 unlock 命令 ack 的锁代次核对
（`bootConsistent`）；内件是否移走只由**托盘标签/重量差值**或 `actual:true` 巡检扫码决定。

**同一可见位置只有一个有效授权。** 槽位标识：老整页屏是 `screen:<screen>:full`（整屏一页），
新分区屏是 `screen:<screen>:zone:<zone>`，纸质屏是 `paper:<cover>:<bay>[:<segment>]`。
`direct()` 下发即预留槽位，光学确认后转 `active`；同槽位出现第二笔不同回执直接
`DOUBLE_AUTHORIZATION`。因此“旧屏仍可见的一处同时授权两位领用者”在状态机上不可能发生。

**长格拆分与老屏限制。** `around.longBays`（n1/n2）才接受 `size:'long'`，e1 等非长格返回
`LONG_BAY_REQUIRED`（即“双格长件不能在 e1 存放”）。长格可逻辑拆段；新屏按 zone/段并行独立
指认；老整页屏一页只能明确指认一笔，`planGroup` 会把同组第二笔标为
`OLD_FULL_SCREEN_CANNOT_INDEPENDENTLY_DIRECT_TWO`，建议纸屏/新屏/柜台协助/换格或当班等候。
柜台可以先完成组内 `completable` 的部分。

**历史不可变。** 每条屏面指示（含台架时间线里的 `seat17`、`spare` 环境读数）只追加；
领取选择在首次 `pickup` 上报时用当时已光学确认的指示生成冻结快照
`selected.direction = {screenId, pageId, digest, bay, opticalConfirmedAt, generation}`。
之后 t=17 的 `optical:false`、换格到 e1、新纸页都只追加 readback/新指示/迁移记录，
不回写 `selected` 与种子记录的 `opticalConfirmedAt:1`。`GET /api/pickups/old-A`
永远回答“当时选了 spanner-7 / old7 / seat17 / n1”。

**换格闸门（n1→e1 主线）。** `requestTransfer` 后依次要求：源格历史托盘曾独立读到该件
（t=11）、目标格兼容且新页光学确认（t=18 回读 / t=22 环境读数不冒名）、终端 `move-received`
（t=23，≤ `moveConfirmLatest:25`）、旧屏被 1 号纸屏实际遮住并由 `display.optical` 核验
（t=24，纸屏窗口 16–42、只能盖 old7）、unlock 锁代次与 t=26 门事件一致、目标托盘读到件
（t=30，恰为 `transfer.moveMs:7`）、源托盘清空（t=31）。全部满足迁移才 `completed` 并
释放源格旧授权；在此之前 `assertBayReassignable('n1', ...)` 抛 `BAY_NOT_REASSIGNABLE`，
新长件 new-L（`by:39`）只能保持 blocked 或等候。

**同一次新取件的三要素联检。** `evaluatePickup` 对每个领取会话检查：存在光学确认且当前
回读未被证伪的指示（**用户实际可确认的文字**）、终端/操作员身份与指示绑定（**终端身份**）、
槽位唯一、会话发起前最新托盘/扫码证明件在格（**当前实物**）、门事件代次一致（佐证）、
会话开始之后出现托盘标签消失/空盘或新巡检扫码（**新鲜移出证据**）。历史扫码（如 t=5
`actual:false` 或 t=10 的旧 `actual:true`）时间早于会话即被拒绝充当新借件凭据。
全部阻断项通过才允许 `completePickup`，并把证据与方向快照写入不可变 `PickupRecord`。

**纸屏的双重职责与时间窗。** `temporary.number=1` 的纸屏垫在遇冷变慢的 old7 上：
在窗口 `[visibleFrom=16, expires=42]` 内，它既让原格 old-A 的领用权在迁移闸门期间持续受保护，
又作为下一组更大替换件 new-L 的明确指示表面（`surface:'paper'` 的纸页同样要经光学回读
内容匹配才激活授权）；超期再用返回 `COVER_EXPIRED`。纸屏是否真的遮住旧屏由带 `cover`
标记的 `display.optical` 核验，而不是靠柜台声明。

**离线晚班与中心对账。** `POST /api/center/status {online:false}` 后所有操作照常落本地台账、
进 outbox；晚班可在柜区入口凭门 + 托盘/扫码 + 屏光学 + 终端身份完成新领取（见
`test/offline.test.mjs`）。中心恢复时 `setCenterOnline(true)` 自动补推 bundle；
`POST /api/reconcile` 对照中心快照输出：`match` / `stale`（中心仍持旧扫码、旧屏旧格位）/
`conflict`（中心称已领但本地无新鲜证据完成记录、屏/格矛盾）/ `local-only`，
并附 `crossChecks`（未光学确认的下发页、锁代次不符的门事件、仅门证据计数）。

**设备韧性。** 舰队对 TCP 断线指数退避重连、UDP 先 `listen` 并周期 history 扫拉；
任何消息带 `boot`，发现代次变化（台架 `restart` 使 boot+1、日志清空、gap）即重置位置并重新同步；
观测按 `device:boot:position:kind` 幂等去重，推送与 history 补录不会重复入账。
`test/resilience.test.mjs` 覆盖丢确认经 history 补回、重启换代次、UDP 隔离期观测补录。

## 主线场景（与 `fixtures/station.json` 对齐）

逻辑时钟由台架控制端 `advance(to)` 驱动，合成事件在 `at` 时刻独立推送：

| t | 事件 | 服务中的意义 |
| --- | --- | --- |
| 1 | old7 full `seat17` optical=true（gen6） | 旧班被指明 old-A→spanner-7→n1 的历史页获光学确认 |
| 5 | console `pickup` left/old-A/n1 `actual:false` | 终端领取选择落冻结快照；未证实，不是取走证据 |
| 11 | latch tray n1 1.65kg tags=[spanner-7] | 独立证明件仍在 n1 |
| 16–42 | 1 号临时纸屏窗口；`cover.canCover=[old7]` | 冷天兜底与 new-L 指示表面 |
| 17 | old7 同页 optical=false | 冷天回读失败，旧屏当前文字不可信（历史确认保留） |
| 18/24/31/34/35/37 | 测试/驱动按闸门注入的光学、遮罩核验、空盘、new-L 在格、纸页确认、移出空盘 | 见 `test/scenario.test.mjs` |
| 22 | new8 zone e1 `spare` optical=true | 东排已实读、有独立空间（环境事实，不冒名新页） |
| 23 | console pickup `phase=move-received` left/old-A/e1 | 旧领取方终端真正确认新格（≤25） |
| 26 | latch door n1 lockBoot=4 unlatched | 门开；与 unlock ack boot=4 核对一致 |
| 30 | latch tray e1 1.65 tags=[spanner-7] | 独立证明迁移完成（23→30 = moveMs 7） |
| 33/39/42 | `prior.heldThrough` / `next.by` / 纸屏到期 | 政策时间窗 |

`test/scenario.test.mjs` 用真实回环 TCP/UDP 把整条剧情断言了一遍，并校验台架
`requests` 中确实发出了 e1 分区 `display`、两次 n1 `unlock`、`terminal-notify`，
且纸屏路径没有向冷旧屏发整页刷新。

## 测试

```bash
npm test
```

`node --test` 自动发现 `test/*.test.mjs`：17 个测试用例——台架协议与控制（任务自带 2 个）、
领域规则 11 个、主线端到端 1 个、离线对账 1 个、设备韧性 1 个、HTTP 冒烟 1 个
（运行器另会加载 `test/helpers.mjs` 辅助模块）。所有测试只用回环端口与临时目录，
可重复运行（已连续多轮验证无抖动）。

## 接真实设备

设备替身实现的就是 `docs/device.md` 的线协议；生产部署时把 `fixtures/station.json` 中
`devices` 的 `port`（台架随机端口）换成真实设备地址/端口（`DeviceFleet` 支持 `host` 与
按设备配置），或用 `startLocalHandover({ addresses, station })` 注入真实地址表。
屏控命令目前下发结构化页描述（`pageId/digest/lines/zone`）；接真实老屏时在
`src/service.mjs` 的下发处把页渲染为整页位图（协议上限 16384 字节/条，超长需分片或走文件通道），
光学回读仍以设备 `display.optical/current` 为准。
