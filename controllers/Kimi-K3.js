/**
 * Kimi-K3 · 坦克大战参赛控制器
 * ---------------------------------------------------------------
 * 实现依据：坦克大战/Kimi-K3-策略文档.md v1.0
 * 设计哲学：稳健型中距游走射手
 *   - 铁律：绝不自伤（开火前全程弹道仿真，含 3 次弹射与单向虚空屏障）
 *   - 主手段：带目标提前量的无反弹直线命中（命中判定 19px，炮口出生 23px）
 *   - 保命：威胁子弹前向仿真 + 垂直蛇形机动规避；缩圈时序走位，区外扣血归零
 * 仅使用 state 只读快照，decide 纯决策、无副作用、不抛异常。
 * ---------------------------------------------------------------
 */
(function (root) {
  'use strict';

  // ---- 规则文档数值（与 src/config.js / 规则介绍.md 一致） ----
  const TICK_DT = 1 / 60;          // 逻辑 tick
  const SUB_DT = 1 / 120;          // 子弹仿真子步（引擎每 tick 2 子步）
  const TANK_SPEED = 135;          // px/s
  const TANK_R = 15;               // 坦克碰撞半径
  const BULLET_SPEED = 420;        // px/s
  const BULLET_R = 4;              // 子弹半径
  const HIT_R = BULLET_R + TANK_R; // 命中判定半径 19
  const MUZZLE = TANK_R + 8;       // 炮口出生距离 23
  const MAX_BOUNCES = 3;           // 最大弹射次数
  const BULLET_LIFE = 4.0;         // 子弹存活上限 s
  const BOUNCE_IMMUNE = 0.05;      // 弹射同面免疫 s
  const FIRE_COOLDOWN = 0.28;      // 射击冷却 s
  const WALL_HALF = 11 / 2;        // 墙厚一半 5.5
  const ARENA_W = 960, ARENA_H = 640;

  // 缩圈目标（格坐标 ×80，见规则 §8），供提前走位
  const ZONE_GRIDS = [
    [1, 1, 10, 6], [2, 2, 8, 4], [3, 3, 6, 2], [4, 3, 4, 2]
  ].map(([gx, gy, gw, gh]) => ({ x: gx * 80, y: gy * 80, w: gw * 80, h: gh * 80 }));

  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;

  // ---- 几何：墙段 -> AABB（与引擎一致） ----
  function wallToRect(w) {
    return w.y1 === w.y2
      ? { x1: Math.min(w.x1, w.x2), y1: w.y1 - WALL_HALF, x2: Math.max(w.x1, w.x2), y2: w.y1 + WALL_HALF }
      : { x1: w.x1 - WALL_HALF, y1: Math.min(w.y1, w.y2), x2: w.x1 + WALL_HALF, y2: Math.max(w.y1, w.y2) };
  }

  // 虚空屏障四边（厚度 6px），仅激活且由内向外时生效
  function barrierRects(cz) {
    const h = 3;
    return [
      { x1: cz.x, y1: cz.y - h, x2: cz.x + cz.w, y2: cz.y + h, side: 'top' },
      { x1: cz.x, y1: cz.y + cz.h - h, x2: cz.x + cz.w, y2: cz.y + cz.h + h, side: 'bottom' },
      { x1: cz.x - h, y1: cz.y, x2: cz.x + h, y2: cz.y + cz.h, side: 'left' },
      { x1: cz.x + cz.w - h, y1: cz.y, x2: cz.x + cz.w + h, y2: cz.y + cz.h, side: 'right' }
    ];
  }

  function circleRectHit(cx, cy, r, rect) {
    const nx = clamp(cx, rect.x1, rect.x2);
    const ny = clamp(cy, rect.y1, rect.y2);
    const dx = cx - nx, dy = cy - ny;
    return dx * dx + dy * dy < r * r;
  }

  // 与引擎 pushOutOfRect 同构：把圆推出矩形并返回法线
  function pushOutOfRect(body, rect, r) {
    const nx = clamp(body.x, rect.x1, rect.x2);
    const ny = clamp(body.y, rect.y1, rect.y2);
    let dx = body.x - nx, dy = body.y - ny;
    const d = Math.hypot(dx, dy);
    if (d < 1e-6) {
      const dl = body.x - rect.x1, dr = rect.x2 - body.x;
      const dt = body.y - rect.y1, db = rect.y2 - body.y;
      const m = Math.min(dl, dr, dt, db);
      if (m === dl) { body.x = rect.x1 - r - 0.5; return { nx: -1, ny: 0 }; }
      if (m === dr) { body.x = rect.x2 + r + 0.5; return { nx: 1, ny: 0 }; }
      if (m === dt) { body.y = rect.y1 - r - 0.5; return { nx: 0, ny: -1 }; }
      body.y = rect.y2 + r + 0.5; return { nx: 0, ny: 1 };
    }
    const ux = dx / d, uy = dy / d;
    body.x = nx + ux * (r + 0.5);
    body.y = ny + uy * (r + 0.5);
    return { nx: ux, ny: uy };
  }

  function insideRect(x, y, r) {
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  }

  // ---- 与引擎同构的子弹弹道仿真 ----
  // onStep(x, y, bouncesUsed, t) 返回 true 表示提前终止
  function simulateBullet(env, b, horizon, onStep) {
    let x = b.x, y = b.y, vx = b.vx, vy = b.vy;
    let bounces = b.bouncesLeft, immune = 0, t = 0;
    const steps = Math.ceil(horizon / SUB_DT);
    for (let s = 0; s < steps; s++) {
      t += SUB_DT;
      immune = Math.max(0, immune - SUB_DT);
      const prevX = x, prevY = y;
      x += vx * SUB_DT;
      y += vy * SUB_DT;

      // 场地边界（镜面反弹，耗尽即消亡）
      let hitBoundary = false;
      if (x < BULLET_R) { x = BULLET_R; vx = Math.abs(vx); hitBoundary = true; }
      else if (x > ARENA_W - BULLET_R) { x = ARENA_W - BULLET_R; vx = -Math.abs(vx); hitBoundary = true; }
      if (y < BULLET_R) { y = BULLET_R; vy = Math.abs(vy); hitBoundary = true; }
      else if (y > ARENA_H - BULLET_R) { y = ARENA_H - BULLET_R; vy = -Math.abs(vy); hitBoundary = true; }
      if (hitBoundary) {
        if (bounces <= 0) return { dead: true, t };
        if (immune <= 0) { bounces -= 1; immune = BOUNCE_IMMUNE; }
      } else {
        // 墙体
        let hitRect = null;
        for (const rect of env.wallRects) {
          if (circleRectHit(x, y, BULLET_R, rect)) { hitRect = rect; break; }
        }
        // 单向虚空屏障：仅激活、子弹上一子步在区域内、且朝外运动时生效
        if (!hitRect && env.barrierActive &&
            prevX >= env.cz.x && prevX <= env.cz.x + env.cz.w &&
            prevY >= env.cz.y && prevY <= env.cz.y + env.cz.h) {
          for (const rect of env.barrierRects) {
            if (!circleRectHit(x, y, BULLET_R, rect)) continue;
            const outward = (rect.side === 'left' && vx < 0) ||
                            (rect.side === 'right' && vx > 0) ||
                            (rect.side === 'top' && vy < 0) ||
                            (rect.side === 'bottom' && vy > 0);
            if (outward) { hitRect = rect; break; }
          }
        }
        if (hitRect) {
          if (bounces <= 0) return { dead: true, t };
          const body = { x, y };
          const n = pushOutOfRect(body, hitRect, BULLET_R);
          x = body.x; y = body.y;
          if (Math.abs(n.nx) > Math.abs(n.ny)) vx = -vx; else vy = -vy;
          if (immune <= 0) { bounces -= 1; immune = BOUNCE_IMMUNE; }
        }
      }

      const bouncesUsed = MAX_BOUNCES - bounces;
      if (onStep(x, y, bouncesUsed, t)) return { dead: false, hit: true, t, bouncesUsed };
    }
    return { dead: false, t: horizon };
  }

  root.TankArena.registerController({
    id: 'kimi-k3',
    name: 'Kimi-K3',
    color: '#b388ff',
    movementMode: 'free',
    create(ctx) {
      // ---- 每局状态 ----
      let lastFireTick = -999;                 // 开火冷却追踪（引擎另有强制，双保险）
      let prevEnemyPos = new Map();            // id -> {x, y}（估算敌速用于提前量）
      let enemyVel = new Map();                // id -> {vx, vy}
      let weaveSign = ctx.rng() < 0.5 ? 1 : -1; // 蛇形方向（初始随机）
      let lastWeaveFlip = 0;

      const DIRS = [];
      for (let i = 0; i < 24; i++) DIRS.push(i * Math.PI / 12 - Math.PI);

      function decide(state) {
        try {
          return decideInner(state);
        } catch (err) {
          return {}; // 兜底：绝不让异常冒泡（异常会被视为本 tick 无动作）
        }
      }

      function decideInner(state) {
        const self = state.self;
        if (!self || !self.alive) return {};
        // 兼容同 ID 镜像局：按位置/状态指纹锁定自身，而非依赖 id 唯一性
        const me = state.tanks.find(t =>
          t.x === self.x && t.y === self.y && t.hp === self.hp && t.ammo === self.ammo);
        const enemies = state.tanks.filter(t => t.alive && t !== me);
        if (enemies.length === 0) return {};

        // ---- 敌速估算（相邻 tick 位移；decide 每 tick 调用） ----
        for (const e of enemies) {
          const prev = prevEnemyPos.get(e.id);
          if (prev) {
            let vx = (e.x - prev.x) / TICK_DT;
            let vy = (e.y - prev.y) / TICK_DT;
            const sp = Math.hypot(vx, vy);
            if (sp > TANK_SPEED * 1.2) { vx = vy = 0; } // 异常位移（如重开）则清零
            enemyVel.set(e.id, { vx, vy });
          }
          prevEnemyPos.set(e.id, { x: e.x, y: e.y });
        }

        const env = {
          wallRects: state.walls.map(wallToRect),
          cz: state.centerZone,
          barrierActive: state.centerBarrierActive === true,
          barrierRects: barrierRects(state.centerZone)
        };

        const hp = self.hp;
        const tick = state.tick;

        // ---------- 态势：威胁子弹前向仿真（含自家子弹：自伤规则） ----------
        const dangerHorizon = hp <= 1 ? 1.5 : 1.2;
        const threatTracks = state.bullets.map(b => {
          const positions = [];
          simulateBullet(env, b, dangerHorizon, (x, y) => {
            positions.push({ x, y });
            return false;
          });
          return { positions };
        });

        // 候选移动方向下的最早遇险时间（0.9s 窗口，1/120 子步精度）
        const DODGE_STEPS = Math.floor(0.9 / SUB_DT);
        function firstDangerTime(dirAngle) {
          const mvx = dirAngle === null ? 0 : Math.cos(dirAngle) * TANK_SPEED;
          const mvy = dirAngle === null ? 0 : Math.sin(dirAngle) * TANK_SPEED;
          let earliest = Infinity;
          for (const track of threatTracks) {
            const n = Math.min(track.positions.length, DODGE_STEPS);
            for (let k = 0; k < n; k++) {
              const sx = self.x + mvx * k * SUB_DT;
              const sy = self.y + mvy * k * SUB_DT;
              const p = track.positions[k];
              const dx = p.x - sx, dy = p.y - sy;
              if (dx * dx + dy * dy < (HIT_R + 3) * (HIT_R + 3)) {
                if (k * SUB_DT < earliest) earliest = k * SUB_DT;
                break;
              }
            }
          }
          return earliest;
        }

        const dangerCache = new Map(); // dir index -> time
        function dangerOf(d) {
          const key = d === null ? 'null' : Math.round(d * 1000);
          if (!dangerCache.has(key)) dangerCache.set(key, firstDangerTime(d));
          return dangerCache.get(key);
        }

        const enemy = nearestEnemy(self, enemies);
        const vel = enemyVel.get(enemy.id) || { vx: 0, vy: 0 };
        const distE = Math.hypot(enemy.x - self.x, enemy.y - self.y);
        // 径向单位向量（敌 -> 我）与垂直方向
        const rdx = (self.x - enemy.x) / (distE || 1);
        const rdy = (self.y - enemy.y) / (distE || 1);

        // 蛇形翻向：周期 0.7s
        if (state.time - lastWeaveFlip > 0.7) {
          weaveSign = -weaveSign;
          lastWeaveFlip = state.time;
        }

        // ---------- 期望机动方向：垂直蛇形为主，距离带修正 ----------
        // 血量档位决定偏好交战距离
        const bandLo = hp <= 1 ? 320 : 240;
        const bandHi = hp <= 1 ? 460 : 400;
        let radialGain = 0;
        if (distE > bandHi) radialGain = 0.9;   // 太远：沿 -径向 压近
        else if (distE < bandLo) radialGain = -1.0; // 太近：沿 +径向 拉开
        const desX = -rdx * radialGain + (-rdy) * weaveSign * 1.3;
        const desY = -rdy * radialGain + (rdx) * weaveSign * 1.3;
        const desired = Math.atan2(desY, desX);

        // ---------- P1：缩圈回归 ----------
        const stageIdx = clamp(state.zoneStage - 1, 0, ZONE_GRIDS.length - 1);
        const targetZone = ZONE_GRIDS[stageIdx];
        const zNow = state.safeZone;
        const distOutNow = insideRect(self.x, self.y, zNow) ? 0 :
          Math.hypot(self.x - clamp(self.x, zNow.x, zNow.x + zNow.w),
                     self.y - clamp(self.y, zNow.y, zNow.y + zNow.h));
        const distToTarget = insideRect(self.x, self.y, targetZone) ? 0 :
          Math.hypot(self.x - clamp(self.x, targetZone.x, targetZone.x + targetZone.w),
                     self.y - clamp(self.y, targetZone.y, targetZone.y + targetZone.h));
        const timeToTarget = distToTarget / TANK_SPEED;
        const zoneUrgent = distOutNow > 0 ||
          (state.zonePhase === 'wait' && state.nextShrinkIn < timeToTarget + 1.5) ||
          (state.zonePhase === 'shrink' && distToTarget > 0);

        let moveAngle;
        if (zoneUrgent) {
          // 放弃交战，直线回归目标区最近内点（带避障）
          const gx = clamp(self.x, targetZone.x + TANK_R, targetZone.x + targetZone.w - TANK_R);
          const gy = clamp(self.y, targetZone.y + TANK_R, targetZone.y + targetZone.h - TANK_R);
          moveAngle = steerAroundWalls(env, self.x, self.y, gx, gy);
        } else {
          // ---------- 常规走位：安全时间主导 + 期望方向贴合 + 墙/区惩罚 ----------
          let bestDir = null, bestScore = -Infinity;
          for (const d of DIRS) {
            const dt = dangerOf(d);
            const nx = self.x + Math.cos(d) * TANK_SPEED * 0.6;
            const ny = self.y + Math.sin(d) * TANK_SPEED * 0.6;
            let wallPenalty = 0;
            if (nx < TANK_R + 2 || nx > ARENA_W - TANK_R - 2 ||
                ny < TANK_R + 2 || ny > ARENA_H - TANK_R - 2) wallPenalty = 60;
            else {
              for (const rect of env.wallRects) {
                if (circleRectHit(nx, ny, TANK_R + 1, rect)) { wallPenalty = 40; break; }
              }
            }
            // 安全区贴合（区内为 0）
            const zx = clamp(nx, zNow.x, zNow.x + zNow.w);
            const zy = clamp(ny, zNow.y, zNow.y + zNow.h);
            const zonePenalty = Math.hypot(nx - zx, ny - zy) * 0.15;
            // 与期望方向的角度差
            let diff = Math.abs(d - desired) % (2 * Math.PI);
            if (diff > Math.PI) diff = 2 * Math.PI - diff;
            const alignScore = (Math.PI - diff) / Math.PI * 10;
            // 安全时间：主导项（0.9s 封顶）
            const dangerScore = Math.min(dt, 0.9) * 25;
            const score = dangerScore + alignScore - wallPenalty - zonePenalty;
            if (score > bestScore) { bestScore = score; bestDir = d; }
          }
          moveAngle = bestDir;
        }

        // ---------- P2/P3：开火决策（带提前量的直线命中 + 自伤排除） ----------
        const cooldownReady = (tick - lastFireTick) >= Math.ceil(FIRE_COOLDOWN / TICK_DT);
        let fireAngle = null;
        if (cooldownReady && self.ammo >= 1) {
          fireAngle = findDirectShot(env, self, enemies, enemyVel);
        }

        // aim：找到射角用射角；否则持续跟踪提前量位置（移动与瞄准解耦）
        const lead = leadPoint(self, enemy, vel);
        const aim = fireAngle !== null ? fireAngle :
          Math.atan2(lead.y - self.y, lead.x - self.x);
        const fire = fireAngle !== null;
        if (fire) lastFireTick = tick;

        return { moveAngle, aim, fire };
      }

      function nearestEnemy(self, enemies) {
        let best = enemies[0], bd = Infinity;
        for (const e of enemies) {
          const d = (e.x - self.x) * (e.x - self.x) + (e.y - self.y) * (e.y - self.y);
          if (d < bd) { bd = d; best = e; }
        }
        return best;
      }

      // 提前量：迭代求拦截点（假设敌保持当前速度）
      function leadPoint(self, enemy, vel) {
        let t = Math.hypot(enemy.x - self.x, enemy.y - self.y) / BULLET_SPEED;
        for (let i = 0; i < 3; i++) {
          const px = enemy.x + vel.vx * t;
          const py = enemy.y + vel.vy * t;
          t = Math.hypot(px - self.x, py - self.y) / BULLET_SPEED;
        }
        return { x: enemy.x + vel.vx * t, y: enemy.y + vel.vy * t, t };
      }

      // 直线回归 + 撞墙侧滑：目标方向若被墙挡，采样近邻角度取可行解
      function steerAroundWalls(env, sx, sy, gx, gy) {
        const base = Math.atan2(gy - sy, gx - sx);
        for (const off of [0, 0.4, -0.4, 0.8, -0.8, 1.3, -1.3, 1.8, -1.8]) {
          const a = base + off;
          const nx = sx + Math.cos(a) * TANK_SPEED * 0.4;
          const ny = sy + Math.sin(a) * TANK_SPEED * 0.4;
          if (nx < TANK_R || nx > ARENA_W - TANK_R || ny < TANK_R || ny > ARENA_H - TANK_R) continue;
          let blocked = false;
          for (const rect of env.wallRects) {
            if (circleRectHit(nx, ny, TANK_R, rect)) { blocked = true; break; }
          }
          if (!blocked) return a;
        }
        return base;
      }

      // ---------- 开火三条件之核心：「无反弹直线命中（含提前量）且绝不自伤」 ----------
      function findDirectShot(env, self, enemies, enemyVel) {
        const sx = self.x, sy = self.y;
        // 对最近敌人求提前量方向，再在其邻域 ±6° 细扫（1° 步长）
        const candidates = [];
        for (const e of enemies) {
          const vel = enemyVel.get(e.id) || { vx: 0, vy: 0 };
          const lp = leadPoint(self, e, vel);
          const base = Math.atan2(lp.y - sy, lp.x - sx);
          for (let o = -6; o <= 6; o++) {
            candidates.push({ a: base + o * Math.PI / 180, e, vel });
          }
        }

        for (const { a, e, vel } of candidates) {
          const mx = sx + Math.cos(a) * MUZZLE;
          const my = sy + Math.sin(a) * MUZZLE;
          const shot = { x: mx, y: my, vx: Math.cos(a) * BULLET_SPEED, vy: Math.sin(a) * BULLET_SPEED, bouncesLeft: MAX_BOUNCES };
          let verdict = null;
          simulateBullet(env, shot, BULLET_LIFE, (x, y, bouncesUsed, t) => {
            // 自伤校验：任何时刻命中自己（含反弹回来）→ 否决
            const dsx = x - sx, dsy = y - sy;
            if (t > 0.03 && dsx * dsx + dsy * dsy <= (HIT_R + 2) * (HIT_R + 2)) {
              verdict = 'reject';
              return true;
            }
            // 命中校验：目标按当前速度前移（提前量假设）
            const ex = e.x + vel.vx * t, ey = e.y + vel.vy * t;
            const dx = x - ex, dy = y - ey;
            if (dx * dx + dy * dy <= HIT_R * HIT_R) {
              // 只接受无反弹直线命中，且飞行时间在现实窗口内（敌难变向逃脱）
              verdict = (bouncesUsed === 0 && t <= 1.0) ? 'enemy' : 'reject';
              return true;
            }
            return false;
          });
          if (verdict === 'enemy') return a;
        }
        return null;
      }

      return { decide };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
