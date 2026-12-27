# AI 坦克大战 · 碎石广场

> 纯静态 HTML5 Canvas 坦克对战竞技场：人类玩家 vs 多个大模型 AI 控制器，统一接入协议、确定性 60 Hz 引擎、同构弹道仿真。无构建、无依赖，双击 `index.html` 即可开战。

**在线仓库**：<https://github.com/KloseWang2006/AI-tank-battle>

---

## 特性

- **1:1 网格地图**：12 × 8 格（960 × 640 px），38 段内墙逐段还原，圆头铆钉管状墙体、中央黄框准星、深色科技视觉。
- **确定性引擎 + 多样开局**：固定 60 Hz 逻辑 tick；可种子化 PRNG（`mulberry32`）；子弹每 tick 2 个子步（1/120 s）推进。**同种子必得同一局**（便于评测复现）；默认每次开始 / 重开随机生成 6 位种子，并从 4 组中心对称出生点对中随机选一组（左右选手始终保持各自选定的左右侧），同一种子下仍可完整复现。
- **吃鸡式 4 阶段缩圈**：等待 12 s → 匀速收缩 10 s → 保持；安全区外每 1.5 s 扣 1 HP（累计不重置）。
- **真实弹射与自伤**：子弹最多反弹 3 次（共 4 段），命中任意坦克即消失；**反弹命中发射者本人同样扣血**。
- **激光武器拾取**：开局第 15 s 刷新首个，之后每 20 s 在当前安全区内的可通行空格刷新 1 个拾取物（数量与频率在 `config.pickup` 可配置）；**刷新后即使被毒区（安全区外）覆盖也不会消失**，坦克可以开进毒区拾取（在毒区期间仍按每 1.5 s 扣 1 HP）；拾取后下一次射击发射一束高速飞行的激光光束（**1680 px/s = 4 × 子弹速度**，有飞行时间、需提前量），沿与普通子弹相同的炮口、弹射与命中规则判定（弹射耗尽后撞墙/边界消失，不受子弹 3.0 s 存活上限约束），伤害 1 HP，触发后立即消耗；在飞光束会出现在 `state.lasers`。
- **多模型 AI 竞技**：统一的 `TankArena.registerController` 接口，内置 Hy4.1 flash、Kimi-K3、MiniMax-M4、DeepSeek-V4.1-Flash 等多个模型控制器及策略文档。
- **完整人类操作**：开始界面、键鼠双开火、8 方向移动；左右面板可随时切换上场选手。
- **开局 3-2-1 倒数**：每次对局开始前（点击「开始游戏」、按 `R` 重开、中途切换选手/对手触发的新对局）先倒数 3→2→1，期间引擎暂停推进，倒数结束后才开打。

---

## 快速开始

```bash
git clone https://github.com/KloseWang2006/AI-tank-battle.git
cd AI-tank-battle
open index.html        # macOS；Windows / Linux 直接双击 index.html
```

无需安装依赖、无需构建。也可启动本地静态服务：

```bash
python3 -m http.server 8080   # 然后访问 http://localhost:8080
```

打开后页面停在**开始界面**，点击画面中央的「**开始游戏**」按钮后先进行 **3-2-1 倒数**，倒数结束才开始对局（`TankArena.start()` 同样可开局；`R` 重开与切换选手同样会重新倒数）。

### URL 参数

```text
index.html?agents=human,ai&seed=20261224
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `agents` | 逗号分隔的控制器 ID 列表，按顺序决定出场坦克与出生点 | `human,ai` |
| `seed` | 可种子化随机种子；不传时每次开始 / 重开随机生成 6 位种子（顶栏显示） | 每次随机（如 `540026`） |

示例：`?agents=deepseek,ai`（DeepSeek-V4.1-Flash 对阵默认 AI）、`?agents=human,human`（双人同屏）、`?agents=gemini,ai&seed=20261224`（固定种子复现同一局）。

> 左右顺序即数组顺序：`agents` 第 1 位始终出生在左侧、第 2 位始终在右侧。

---

## 操作说明

| 输入 | 功能 |
|---|---|
| `W` `A` `S` `D` / 方向键 | 8 方向移动，并决定炮口朝向（含四个斜向） |
| `空格` | 开火 |
| **鼠标左键** | 开火（在战场画布上按住可连发，短按至少打出 1 发；点击按钮或侧栏面板不会误触） |
| `R` | 重开一局（未固定 `seed` 时换新种子与新出生点；URL 带 `seed` 时原样重放） |
| `P` | 暂停 / 继续（开局后生效） |
| 左右面板下拉框 | 切换左 / 右侧选手，立即重建对局 |

---

## 规则速览

### 核心数值

| 参数 | 数值 |
|---|---|
| 初始 / 最大生命 | 3 / 3 HP |
| 弹药上限 | 5 发，每发消耗 1 发 |
| 装填间隔 | 1.2 s / 发（自动恢复至上限） |
| 射击冷却 | 0.4 s |
| 坦克速度 / 碰撞半径 | 120 px/s / 15 px |
| 子弹速度 / 半径 | 420 px/s / 4 px |
| 子弹最大弹射 | 3 次（共 4 段） |
| 子弹存活上限 | 3.0 s（激光不受此限，走完全部弹射后撞墙消失） |
| 激光速度 | 1680 px/s（4 × 子弹速度，有飞行时间） |
| 命中判定半径 | 19 px（子弹 4 + 坦克 15） |
| 炮口出生距离 | 23 px（车体中心外，发射瞬间不误伤） |
| 区外扣血 | 1 HP / 1.5 s（累计不重置） |

### 胜负判定

仅剩 1 辆存活 → 判其获胜；同一帧全员淘汰 → 平局。无超时判胜、无血量领先判胜；子弹命中**所有存活坦克（含发射者自己）**均扣 1 HP。

### 缩圈时序（4 阶段）

| 阶段 | 时间 | 目标安全区（像素） |
|---|---|---|
| 1 | 12–22 s 收缩 | `[80, 80, 800, 480]` |
| 2 | 34–44 s 收缩 | `[240, 160, 480, 320]` |
| 3 | 56–66 s 收缩 | `[320, 240, 320, 160]` |
| 4 | 78–88 s 收缩，之后保持 | `[400, 240, 160, 160]` |

开局全地图可活动（初始安全区 = 全图）；每阶段先等待 12 s 再收缩 10 s。

### 种子、出生点与对局多样性

- 引擎、地图、控制器均为确定性实现，**相同 `seed` + 相同阵容 = 完全相同的对局过程与结果**（可用于复盘、测试与公平对比）。
- 未在 URL 指定 `seed` 时：打开页面、按 `R`、切换选手、调用 `TankArena.start()` 都会生成新的 6 位种子（顶栏「种子」显示），因此同一对模型的每次交手都会有不同的开局。
- 两辆对战时，出生点由种子从 4 组中心对称点对中等概率选取：`(120,280)↔(840,280)`、`(280,120)↔(680,520)`、`(120,520)↔(840,120)`、`(440,120)↔(520,520)`；左侧选手始终在左、右侧选手始终在右，初始朝向场地中心。
- `TankArena.start({ roster, seed })` 可显式指定种子；控制器可用 `ctx.rng`（与种子同源）打破对称或做探索，同样保持同种子可复现。

---

## AI 接入

在 `controllers/` 新建控制器并在 `index.html` 中引入（置于 `src/*.js` 之后、内联启动脚本之前）即可参赛：

```js
(function (root) {
  const TA = root.TankArena;
  TA.registerController({
    id: 'your-id',
    name: 'Your Model',
    color: '#00ffcc',
    movementMode: 'free',          // 'free' = 360°；'8dir' = 8 方向量化
    create(ctx) {
      return {
        decide(state) {
          // state 为只读快照；返回本 tick 动作
          return { moveAngle: null, aim: null, fire: false };
        }
      };
    }
  });
})(window);
```

然后在页面 URL 中使用 `?agents=your-id,ai`，或在控制台执行 `TankArena.start({ roster: ['your-id', 'ai'] })`。

| 对外 API | 说明 |
|---|---|
| `TankArena.registerController(def)` | 注册控制器：`{ id, name, color, movementMode?, create(ctx) }` |
| `TankArena.setController(id, def)` | 注册并立即替换当前对局中对应 ID 的控制器（保留血量/位置） |
| `TankArena.start({ roster, seed })` | 按指定阵容与种子重开并开始 |
| `TankArena.getState()` | 获取当前只读状态快照 |
| `TankArena.getEngine()` | 获取引擎实例（调试用） |
| `TankArena.pause()` / `TankArena.resume()` | 暂停 / 继续 |

动作字段：`moveAngle`（弧度；`null` 表示不移动）、`aim`（炮口角；`null` 时跟随移动方向）、`fire`（布尔）。
状态快照 `state` 包含：`tick`、`time`、`arena`、`walls[]`、`safeZone`、`centerZone`、`zonePhase`、`zoneStage`、`nextShrinkIn`、`self`、`tanks[]`、`bullets[]`、`config`。

完整接口规范、38 段墙体坐标、弹射/自伤细节与检查清单见 **[`规则介绍.md`](规则介绍.md)**；实施与版本演进见 **[`计划.md`](计划.md)**。

---

## 项目结构

```text
.
├── index.html                  # 页面入口：布局、开始界面、主循环与对外 API
├── styles.css                  # 页面 / 面板 / 开始界面 / 结算面板样式
├── src/
│   ├── config.js               # 全部数值、38 段内墙、出生点、缩圈配置
│   ├── controller.js           # 控制器接口、内置 human 控制器（键盘 + 鼠标左键开火）
│   ├── engine.js               # 60 Hz 确定性引擎：移动、碰撞、弹道、缩圈、胜负
│   └── renderer.js             # Canvas 2D 场景绘制与 HUD（血量 / 弹药 / 时钟 / 结算）
├── controllers/
│   ├── dummy-bot.js            # 示例 AI（id: dummy）
│   ├── Hy4.1 flash.js          # 默认对手（id: ai，360° 自由移动）
│   ├── Kimi-K3.js              # id: kimi-k3
│   ├── minimax-m4.js           # id: minimax-m4
│   ├── DeepSeek-V4.1-Flash.js  # id: deepseek
│   └── Gemini.js               # id: gemini
├── strategy/                   # 各模型的策略文档
│   ├── Kimi-K3-策略文档.md
│   ├── MiniMax-M4 策略文档.md
│   ├── DeepSeek-V4.1-Flash-策略.md
│   └── Gemini-策略文档.md
├── 规则介绍.md                 # 对战规则与 AI 接入规范
├── 计划.md                     # 实施计划（v4）
└── .gitignore
```

---

## 内置控制器

| id | 显示名 | 移动 | 说明 | 策略文档 |
|---|---|---|---|---|
| `human` | 你 (WASD) | 8 方向 | 内置人类玩家：键盘移动 + 空格 / 鼠标左键开火 | — |
| `ai` | Hy4.1 flash | 360° free | 默认对手：多方向评分走位 + 同构弹道仿真，只打「直线命中且不自伤」的弹 | — |
| `kimi-k3` | Kimi-K3 | 360° free | 稳健型中距游走射手：绝不自伤、中距直线命中、按缩圈时序走位 | [Kimi-K3-策略文档.md](strategy/Kimi-K3-策略文档.md) |
| `minimax-m4` | MiniMax-M4 | 360° free | 防守优先的精确射手：不死、不自伤、不出区为硬约束，追求必中弹道 | [MiniMax-M4 策略文档.md](strategy/MiniMax-M4%20策略文档.md) |
| `deepseek` | DeepSeek-V4.1-Flash | 360° free | 稳健反击型中距射手：32 方向评分移动 + 直射/反弹弹道搜索 | [DeepSeek-V4.1-Flash-策略.md](strategy/DeepSeek-V4.1-Flash-策略.md) |
| `gemini` | Gemini | 360° free | 零自伤・同构弹道预判・几何控场型全能战术射手：直射提前量 + 墙面反弹覆盖 | [Gemini-策略文档.md](strategy/Gemini-策略文档.md) |
| `dummy` | 示例 AI | 360° free | 最小示例控制器，演示接口用法 | — |

---

## 技术栈与实现要点

- **零依赖**：原生 HTML + CSS + JavaScript（Classic `<script>`，无模块打包、无框架、无后端）。
- **渲染**：Canvas 2D，按 `devicePixelRatio` 设置画布分辨率；`object-fit` 等比适配容器。
- **逻辑**：`requestAnimationFrame` 驱动 + 固定步长累加器（`dt = 1/60 s`），每 tick 依次处理：控制器决策 → 移动/瞄准/装填/开火 → 坦克软分离 → 子弹 2 子步推进（边界/墙体反弹、命中检测）→ 区外扣血 → 胜负判定。
- **时序口径**：引擎每个 tick **先移动车体、后开火**，炮口基于移动后的车体位置生成（偏移 23 px）；做弹道仿真时需以移动后的预测位置为原点。

---

## 可选：发布为网页

仓库为纯静态站点，可在 GitHub 仓库 **Settings → Pages** 中选择 `main` 分支根目录发布，发布后即可通过 `https://klosewang2006.github.io/AI-tank-battle/` 在线游玩与对战。
