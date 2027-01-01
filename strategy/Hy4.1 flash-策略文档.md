# Hy4.1 flash · 策略文档

> 对应实现：`controllers/Hy4.1 flash.js`（`id: 'ai'`，显示名 `Hy4.1 flash`，`movementMode: 'free'`，颜色 `#ff8a4c`）。
> 规则口径：`规则介绍.md`、`src/config.js`；弹道物理：`src/ballistics.js`（`TankArena.Ballistics`）。
> 定位：**全时域弹道硬规避 + 横移走位 + 直射/反弹解搜索**的 360° 自由移动射手，核心信条是「只打直线/反弹必中且绝不伤及自身的弹」。

---

## 1. 设计目标与原则

| 原则 | 落地方式 |
|---|---|
| 绝不自伤 | 开火前逐角弹道仿真（含自身位置 / 预测移动位置）；炮口前方 96 px 有墙直接否决；开火后再对自身移动轨迹做一次 0.9 s 前瞻 |
| 先活下来 | 对场上所有子弹（含自己的）做 1.5 s 轨迹采样，移动候选方向对未来自车轨迹做硬规避否决 |
| 不顶墙、不出圈 | 移动候选沿方向做 12/24/36/48 px 四点墙检；区外或缩圈迫近时切回安全区中心流场导航 |
| 弹道求解优先直射 | 先在中位数方向 ±0.45 rad 细扫（步长随距离自适应）；每 2 tick 再补一轮 72 角全周扫描找反弹解 |
| 数值全部读配置 | 不使用写死规则常量（`CFG.tankSpeed / bulletSpeed / bulletBounces / bulletLifetime / fireCooldown / wallThick / tankRadius / bulletRadius / tickRate / CELL / COLS / ROWS` 等） |
| 确定性 | 自身不调用 `ctx.rng()`，同一状态快照必得同一动作 |

---

## 2. 运行节拍与同构仿真

- 引擎固定 60 Hz；本控制器的弹道仿真子步 `SIM_DT = 1 / (CFG.tickRate * 2) = 1/120 s`，与引擎每 tick 2 子步推进的节拍一致。
- 推进逻辑复用 `src/ballistics.js`：`advanceBullet(b, world)` 先按 `SIM_DT` 扣减 `bounceImmune`，再调用 `Ballistics.step(b, world, SIM_DT)` 完成「位移 → 边界/墙体镜面反弹 → 弹射次数扣减」，返回 `false` 表示弹射耗尽、子弹消亡。
- 场地 `world` 由 `Ballistics.createWorld(...)` 在首次 `decide` 时按 `state.walls` 构建一次并缓存（`rects` 供墙检/线段采样，内部桶供 `step` 查询）。
- 常量：命中半径 `HIT_R = bulletRadius + tankRadius = 19`；炮口偏移 `tankRadius + 8 = 23`。

### 2.1 单发子弹仿真 `simulate(b, world, self, enemy, maxSteps, ev, predCap)`

每个子步（1/120 s）：

1. 推进子弹；消亡即结束循环。
2. **自伤校验**：子弹位置与 `self` 距离 ≤ `HIT_R` → `{ safe: false }`。
3. **命中校验**：与 `enemy` 当前位置距离 ≤ `HIT_R`，或与按敌速 `ev` 外推的预测位置（外推时长 `min(t, predCap)`，`predCap = 1.2 s`）距离 ≤ `HIT_R - 1.5` → `{ safe: true, hitEnemy: true, time: t, bounces }`。
4. 用完 `ceil(CFG.bulletLifetime / SIM_DT)` 步仍未命中 → `{ safe: true, hitEnemy: false, time: Infinity }`。

### 2.2 轨迹采样 `samplePath(b, world, horizon)`

从快照子弹出发（`bounceImmune` 缺省 0），以 1/120 s 子步推进 `horizon` 秒，每 2 个子步（1/60 s）记一点 `{ t, x, y }`，供硬规避使用。

---

## 3. 每个 tick 的决策流程

`decide(state)` 全程包在 `try / catch` 中：任何异常返回 `{}`（本 tick 无动作，不让异常冒泡）。

### 3.1 态势感知

- **敌人**：所有存活且 `id !== self.id` 的坦克，按到自身距离升序；只取**最近一名**作为 `enemy`。
- **敌速估计 `ev`**：由上一 tick 记录的 `prevPos` 与当前坐标差分 `(enemy - prev) / Δt`，逐轴 clamp 到 `±tankSpeed`，再做指数平滑 `0.4 × 旧值 + 0.6 × 新值`。
- **安全区**：`distToEdge = min(到四边距离)`；
  - `outside = distToEdge < 36`；
  - `zoneUrgent = outside || (zonePhase === 'shrink' && distToEdge / tankSpeed < 1.2)`（仅区外或正在收缩且距边不足 1.2 s 时回区，避免中心区内被回区逻辑锁死）。
- **拾取物**：仅当 `laserCharges === 0` 时考虑；只取**当前安全区内**距自身最近的拾取物；为其所在格建/缓存网格流场（`buildFlow`，8 邻域 BFS，`segClear` 每边 6 点采样、半径 `tankRadius + 1`）。
- **流场导航**：
  - 回区目标 = 安全区中心格 → `flowCache`（按目标格缓存）；
  - 拾取目标 = 拾取物所在格 → `pickupFlowCache`；
  - 当前格流向角不可用（负数/越界）时回退为直指目标角。
  - `buildFlow(targetX, targetY, wallRects)`：从目标格反向 BFS，为每个可达格记录「走向目标格的下一步方向角」。

### 3.2 移动决策（16 方向评分）

候选方向 `a = k · π/8`（`k = 0..15`，22.5° 步长）。每个方向累加得分 `s`：

| 项 | 规则 | 分值 |
|---|---|---|
| 撞墙 / 越界 | 沿 `a` 在 `d = 12, 24, 36, 48 px` 处：越出内缩 `tankRadius + 6` 的场地，或 `tankBlocked(x, y)`（`tankRadius + 2` 与墙相交） | `−1000` |
| 出安全区 | 前方 90 px 投影点落在安全区内缩 10 px 之外 | `−60` |
| 弹道硬规避 | 沿 `a` 以 `tankSpeed` 移动的未来位置 `me + dir · tankSpeed · t` 与任一子弹采样点距离小于安全半径：一般 `HIT_R + 7`；若 `tick - lastFireTick ≤ 9`（刚开火）且该弹为己方弹，则加严为 `HIT_R + 12` | `−10000`（区外 `−2000`） |
| 回区（`zoneUrgent`） | `cos(angleDiff(a, goalAngle)) × (outside ? 200 : 90)`，`goalAngle` 来自安全区中心流场（或直指中心） | 见左 |
| 横移走位（常规） | `|sin(angleDiff(a, toEnemy))| × 20`（以垂直于敌向的侧移为主，避免迎弹直线） | `0..20` |
| 距离带控制（常规） | 远距 `> 340`：`cos(angleDiff(a, toEnemy)) × 12`（贴近）；近距 `< 130`：`cos(angleDiff(a, toEnemy + π)) × 42`（后撤） | 见左 |
| 顺路捡激光（常规） | 有拾取目标时 `cos(angleDiff(a, pickupDir)) × (55 + 15 × (1 − min(1, pickupDist / 600)))` | 约 `55..70` |
| 射界奖励 | 若当前 `s > −50` 且从前方 44 px 处到敌人的视线无墙（`lineClear`，18 px 采样、半径 `bulletRadius`） | `+20` |
| 方向惯性 | `cos(angleDiff(a, lastMove)) × 3` | `−3..3` |

- 取 `s` 最大者为 `bestAngle`。
- **开火锁定**：上一 tick 普通子弹开火成功时记录的 `lockMove`（即当时的移动方向）会在本 tick 覆盖 `bestAngle` 一次，避免开火后立刻变向撞上自己的弹。
- `lastMove = bestAngle` 作为下 tick 的惯性基准。

### 3.3 射击决策

**开火前置条件 `ready`**：

- `(ammo > 0 || laserCharges > 0)`；
- 非弹药保留：`ammoKeep = !hasLaser && ammo === 1 && enemy && hp > enemy.hp`（领先且普通弹药只剩 1 发时留弹）；
- 无敌方/己方近弹威胁：`ownBulletNear` = 存在己方子弹距自身 `< 80 px` 且 `(me − b) · v > 0`（正朝自身飞来）；
- 冷却：`state.time − lastFire ≥ fireCooldown + 0.03`。

**候选角评估 `evalAngle(a)`**：

1. **近墙否决**：炮口（`me + 23 px`）沿 `a` 前方每 12 px 检查至 96 px，若 `bulletRadius + 2` 与墙相交 → 直接判定不合格（贴墙开火极易反弹自伤）。
2. 构造子弹：`x,y = me + cos/sin(a) × (tankRadius + 8)`，速度 `bulletSpeed`，`bouncesLeft = CFG.bulletBounces`，`bounceImmune = 0`。
3. 自身安全包络 `simSelf`：
   - 持有激光（本次开火是激光）：预测为本 tick 按 `bestAngle` 移动一 tick 后的位置（`tankSpeed / tickRate`）；
   - 普通子弹：取当前原地位置 `me`。
4. 调 `simulate(..., maxSteps = ceil(bulletLifetime / SIM_DT), ev, predCap = 1.2)`，返回 `{ ok: safe && hitEnemy, bounces, time }`。

**角度扫描与择优**：

- 基准 `aim = toEnemy`；局部细扫 `off ∈ [−0.45, +0.45] rad`，步长 `step = min(0.02, atan2(HIT_R × 0.6, max(80, distEnemy)))`（越近越细）。
- 全周扫描：每 ≥ 2 tick 追加 72 个角度（`k · π/36`，5° 步长，节流 `lastBankTick`）。
- 采纳条件（`consider`）：
  - `ok` 为真；
  - 弹射次数 `bounces ≤ (hasLaser ? 1 : 2)`；
  - 飞行时间 `time ≤ limitT`：普通 `bounces=0 → 1.0 s，>0 → 1.3 s`；激光 `bounces=0 → 1.2 s，>0 → 1.6 s`；
  - 代价 `cost = time × (bounces > 0 ? 0.75 : 1)`（同等时间优先反弹少、飞行短）；新解需比当前最优 `cost` 低 0.03 以上，或 `|Δcost| ≤ 0.03` 且弹射更少才替换。

**开火前自伤前瞻（仅普通子弹）**：

- 对选中解生成新弹 `nb`，`samplePath(nb, world, 0.9)` 采样 0.9 s；
- 与自身按 `bestAngle` 匀速移动 0.9 s 的轨迹比较：距离 ≤ `(HIT_R + 4)` 即视为会撞上自己 → `selfDanger`，放弃开火。
- 激光跳过此次前瞻（激光为 4 倍弹速近瞬时完成射击）。

**输出**：

- 成功：`aim = best.angle`，`fire = true`，更新 `lastFire = state.time`、`lastFireTick = state.tick`，普通子弹记 `lockMove = bestAngle`。
- 失败 / 未就绪：`aim = toEnemy`（持续瞄准），`fire = false`，`moveAngle = bestAngle`。

---

## 4. 自伤与威胁防护小结

1. **开火前**：近墙否决（炮口前 96 px）→ 逐角弹道仿真校验「不自伤 + 命中」→ 普通子弹再做 0.9 s 自身轨迹前瞻。
2. **移动中**：所有 680 px 内子弹（含己方弹）1.5 s 轨迹采样，任一候选方向会让自车在 1.5 s 内进入安全半径即被一票否决（刚发射的己方弹额外加严到 `HIT_R + 12`）。
3. **开火后**：`lockMove` 保持一拍移动方向，降低「开火即变向撞弹」概率。

---

## 5. 配置依赖（全部来自 `src/config.js`）

| 配置项 | 当前值 | 用途 |
|---|---|---|
| `tickRate` | 60 | 仿真子步 `SIM_DT = 1/(tickRate×2)` |
| `tankSpeed` | 120 | 自车轨迹外推、敌速 clamp、回区时间估算 |
| `bulletSpeed` | 420 | 子弹仿真初速 |
| `bulletBounces` | 3 | 弹射上限与反弹解判定 |
| `bulletLifetime` | 3.0 s | 单发仿真最大步数 |
| `fireCooldown` | 0.4 s | 开火冷却（额外 +0.03 s 余量） |
| `tankRadius` / `bulletRadius` | 15 / 4 | 命中半径 19、炮口偏移 23、墙检余量 |
| `arenaWidth` / `arenaHeight` | 960 / 640 | 边界墙检 |
| `wallThick` | 11 | 传入 `Ballistics.createWorld` |
| `CELL` / `COLS` / `ROWS` | 80 / 12 / 8 | 网格流场与格子索引 |

---

## 6. 已知边界与可改进方向

- **只针对最近的一名敌人**做威胁/命中建模；多目标混战时其余敌人只在硬规避（所有子弹）中被动处理。
- **弹道威胁采样有距离上限**：只对距自身 ≤ 680 px 的子弹做 1.5 s 轨迹采样。
- **激光未纳入硬规避**：控制器的移动威胁只读 `state.bullets`，未读取 `state.lasers`；持有激光时开火按瞬时处理，不做 0.9 s 自身轨迹前瞻。
- **反弹解搜索**：全周 72 角每 2 tick 才扫一次（节流），期间仅做 ±0.45 rad 局部细扫。
- 网格流场只用于回区与拾取导航，非完整寻路；被墙完全隔断时依赖当前格流场/直指回退。

---

## 7. 变更记录

- **2026-12-24**：作为默认对手（`id: 'ai'`）加入 `controllers/Hy4.1 flash.js`，配套本文件所描述的策略实现。
- **2027-01-01**：弹道物理迁移至共享深模块 `src/ballistics.js`（`TankArena.Ballistics`），`advanceBullet` / `simulate` / `samplePath` 复用 `Ballistics.step` 与 `createWorld`；移动评分、射击求解与自伤防护逻辑不变。
