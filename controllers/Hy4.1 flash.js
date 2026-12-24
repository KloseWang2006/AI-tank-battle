(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};
  const CFG = TA.CONFIG;

  // Hy4.1 flash v2：目标速度预测 + 同构弹道仿真 + 反弹威胁规避 + 弹药纪律
  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
  const angleDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const BULLET_R = CFG.bulletRadius;
  const TANK_R = CFG.tankRadius;
  const HIT_R = BULLET_R + TANK_R;
  const SIM_DT = 1 / (CFG.tickRate * 2); // 与引擎同构：1/120 s 子步

  function circleRectHit(cx, cy, r, rect) {
    const nx = clamp(cx, rect.x1, rect.x2), ny = clamp(cy, rect.y1, rect.y2);
    const dx = cx - nx, dy = cy - ny;
    return dx * dx + dy * dy < r * r;
  }
  function pushOut(body, rect, r) {
    const nx = clamp(body.x, rect.x1, rect.x2), ny = clamp(body.y, rect.y1, rect.y2);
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
  function buildWallRects(walls) {
    const h = CFG.wallThick / 2;
    return walls.map(w => w.y1 === w.y2
      ? { x1: Math.min(w.x1, w.x2), y1: w.y1 - h, x2: Math.max(w.x1, w.x2), y2: w.y1 + h }
      : { x1: w.x1 - h, y1: Math.min(w.y1, w.y2), x2: w.x1 + h, y2: Math.max(w.y1, w.y2) });
  }
  function buildCenterRects(cz) {
    const c = cz.borderThick / 2;
    return [
      { x1: cz.x, y1: cz.y - c, x2: cz.x + cz.w, y2: cz.y + c, side: 'top' },
      { x1: cz.x, y1: cz.y + cz.h - c, x2: cz.x + cz.w, y2: cz.y + cz.h + c, side: 'bottom' },
      { x1: cz.x - c, y1: cz.y, x2: cz.x + c, y2: cz.y + cz.h, side: 'left' },
      { x1: cz.x + cz.w - c, y1: cz.y, x2: cz.x + cz.w + c, y2: cz.y + cz.h, side: 'right' }
    ];
  }
  const insideCenter = (x, y, cz) => x >= cz.x && x <= cz.x + cz.w && y >= cz.y && y <= cz.y + cz.h;

  // 单子步推进：边界 / 墙体 / 单向虚空屏障，返回 false 表示弹射耗尽
  function advanceBullet(b, state, wallRects, centerRects) {
    b.bounceImmune = Math.max(0, b.bounceImmune - SIM_DT);
    const prev = { x: b.x, y: b.y };
    b.x += b.vx * SIM_DT;
    b.y += b.vy * SIM_DT;

    let hitBoundary = false;
    if (b.x < BULLET_R) { b.x = BULLET_R; b.vx = Math.abs(b.vx); hitBoundary = true; }
    else if (b.x > CFG.arenaWidth - BULLET_R) { b.x = CFG.arenaWidth - BULLET_R; b.vx = -Math.abs(b.vx); hitBoundary = true; }
    if (b.y < BULLET_R) { b.y = BULLET_R; b.vy = Math.abs(b.vy); hitBoundary = true; }
    else if (b.y > CFG.arenaHeight - BULLET_R) { b.y = CFG.arenaHeight - BULLET_R; b.vy = -Math.abs(b.vy); hitBoundary = true; }
    if (hitBoundary) {
      if (b.bouncesLeft <= 0) return false;
      if (b.bounceImmune <= 0) { b.bouncesLeft -= 1; b.bounceImmune = CFG.bounceImmune; }
    }

    let hitRect = null;
    for (const r of wallRects) {
      if (circleRectHit(b.x, b.y, BULLET_R, r)) { hitRect = r; break; }
    }
    if (!hitRect && state.centerBarrierActive && insideCenter(prev.x, prev.y, state.centerZone)) {
      for (const r of centerRects) {
        if (!circleRectHit(b.x, b.y, BULLET_R, r)) continue;
        const outward = (r.side === 'left' && b.vx < 0) || (r.side === 'right' && b.vx > 0) ||
                        (r.side === 'top' && b.vy < 0) || (r.side === 'bottom' && b.vy > 0);
        if (outward) { hitRect = r; break; }
      }
    }
    if (hitRect) {
      if (b.bouncesLeft <= 0) return false;
      const n = pushOut(b, hitRect, BULLET_R);
      if (Math.abs(n.nx) > Math.abs(n.ny)) b.vx = -b.vx;
      else b.vy = -b.vy;
      if (b.bounceImmune <= 0) { b.bouncesLeft -= 1; b.bounceImmune = CFG.bounceImmune; }
    }
    return true;
  }

  // 弹道仿真：self 为自身（自伤判定），enemy 为目标，ev 为对手速度（提前量预测）
  function simulate(b, state, wallRects, centerRects, self, enemy, ev, maxSteps) {
    for (let i = 0; i < maxSteps; i++) {
      if (!advanceBullet(b, state, wallRects, centerRects)) break;
      const t = (i + 1) * SIM_DT;
      if (self) {
        const sx = self.x + (self.vx || 0) * t;
        const sy = self.y + (self.vy || 0) * t;
        if ((b.x - self.x) ** 2 + (b.y - self.y) ** 2 <= HIT_R * HIT_R ||
            (b.x - sx) ** 2 + (b.y - sy) ** 2 <= HIT_R * HIT_R) {
          return { safe: false, hitEnemy: false, time: t, bounces: 0 };
        }
      }
      if (enemy) {
        const ex = enemy.x, ey = enemy.y;
        if ((b.x - ex) ** 2 + (b.y - ey) ** 2 <= HIT_R * HIT_R) {
          return { safe: true, hitEnemy: true, time: t,
            bounces: CFG.bulletBounces - b.bouncesLeft };
        }
      }
    }
    return { safe: true, hitEnemy: false, time: Infinity, bounces: 0 };
  }

  // 危险子弹检测：敌方线性外推；自家子弹额外做同构反弹仿真，杜绝回弹自伤
  function bulletThreat(state, wallRects, centerRects, self) {
    let score = 0, ax = 0, ay = 0;
    const horizon = 0.55;
    for (const b of state.bullets) {
      const dx = self.x - b.x, dy = self.y - b.y;
      const v2 = b.vx * b.vx + b.vy * b.vy;
      if (v2 < 1) continue;
      const t = clamp((dx * b.vx + dy * b.vy) / v2, 0, horizon);
      const cx = b.x + b.vx * t, cy = b.y + b.vy * t;
      const d = Math.hypot(self.x - cx, self.y - cy);
      if (d < HIT_R + 16) {
        const w = (1 - t / horizon) * (1 - d / (HIT_R + 16));
        const inv = 1 / Math.max(1, Math.hypot(b.vx, b.vy));
        ax += b.vx * inv * w;
        ay += b.vy * inv * w;
        score += w;
      }
    }
    return { score, angle: score > 0 ? Math.atan2(ay, ax) : null };
  }

  function tankBlocked(x, y, wallRects) {
    for (const r of wallRects) if (circleRectHit(x, y, TANK_R + 2, r)) return true;
    return false;
  }
  function lineClear(x1, y1, x2, y2, barriers) {
    const steps = Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 18);
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t;
      for (const r of barriers) if (circleRectHit(x, y, BULLET_R, r)) return false;
    }
    return true;
  }

  TA.registerController({
    id: 'ai',
    name: 'Hy4.1 flash',
    color: '#ff8a4c',
    movementMode: 'free',
    create() {
      let wallRects = null, centerRects = null;
      let lastFire = -10, lastMove = 0;

      return {
        decide(state) {
          try {
            if (!wallRects) {
              wallRects = buildWallRects(state.walls);
              centerRects = buildCenterRects(state.centerZone);
            }
            const me = state.self;
            const z = state.safeZone;
            const zcx = z.x + z.w / 2, zcy = z.y + z.h / 2;
            const enemies = state.tanks.filter(t => t.alive && t.id !== me.id)
              .sort((a, b) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y));
            const enemy = enemies[0] || null;
                        const threat = bulletThreat(state, wallRects, centerRects, me);

            // 1. 移动决策：安全区 > 避墙/边界 > 躲子弹（含反弹） > 中距侧翼机动
            const margin = 42;
            const outside = me.x < z.x + margin || me.x > z.x + z.w - margin ||
                            me.y < z.y + margin || me.y > z.y + z.h - margin;
            const goalAngle = outside
              ? Math.atan2(zcy - me.y, zcx - me.x)
              : (enemy ? Math.atan2(enemy.y - me.y, enemy.x - me.x) : lastMove);
            const distToEnemy = enemy ? Math.hypot(enemy.x - me.x, enemy.y - me.y) : 999;
            const losBarriers = (state.centerBarrierActive && insideCenter(me.x, me.y, state.centerZone))
              ? wallRects.concat(centerRects) : wallRects;
            let bestAngle = lastMove, bestScore = -Infinity;

            for (let k = 0; k < 16; k++) {
              const a = k * Math.PI / 8;
              const px = me.x + Math.cos(a) * 44, py = me.y + Math.sin(a) * 44;
              let s = 0;
              if (px < TANK_R + 6 || px > CFG.arenaWidth - TANK_R - 6 ||
                  py < TANK_R + 6 || py > CFG.arenaHeight - TANK_R - 6 ||
                  tankBlocked(px, py, wallRects)) s -= 100;
              const pz = me.x + Math.cos(a) * 90, pzy = me.y + Math.sin(a) * 90;
              if (pz < z.x + 10 || pz > z.x + z.w - 10 || pzy < z.y + 10 || pzy > z.y + z.h - 10) s -= 60;
              if (outside) s += Math.cos(angleDiff(a, goalAngle)) * 55;
              else {
                if (distToEnemy < 150) s += Math.cos(angleDiff(a, goalAngle + Math.PI)) * 30;
                else if (distToEnemy > 340) s += Math.cos(angleDiff(a, goalAngle)) * 24;
                else s += Math.cos(angleDiff(a, goalAngle + Math.PI / 2)) * 18;
              }
              if (threat.score > 0) {
                s -= Math.abs(Math.cos(angleDiff(a, threat.angle))) * 220 * threat.score;
              }
              if (enemy && s > -50 && threat.score < 0.25 && lineClear(px, py, enemy.x, enemy.y, losBarriers)) s += 22;
              s += Math.cos(angleDiff(a, lastMove)) * 3; // 抑制抖动
              if (s > bestScore) { bestScore = s; bestAngle = a; }
            }
            lastMove = bestAngle;

            // 2. 瞄准与射击：领导预测 + 同构弹道仿真（直线优先，低风险单次反弹备选）
            const ownBulletNear = state.bullets.some(b => b.ownerId === me.id &&
              Math.hypot(b.x - me.x, b.y - me.y) < 90 &&
              ((me.x - b.x) * b.vx + (me.y - b.y) * b.vy) > 0);
            const ammoKeep = me.ammo === 1 && enemy && me.hp > enemy.hp; // 领先时留 1 发应急
            const distNow = enemy ? Math.hypot(enemy.x - me.x, enemy.y - me.y) : 999;
            const ready = me.ammo > 0 && !ammoKeep && !ownBulletNear && distNow <= 420 &&
                          state.time - lastFire >= CFG.fireCooldown + 0.03;
            let aim = enemy ? Math.atan2(enemy.y - me.y, enemy.x - me.x) : bestAngle;
            let fire = false;
            if (ready && enemy) {
              const dist = Math.hypot(enemy.x - me.x, enemy.y - me.y);
              const tof = dist / CFG.bulletSpeed;
              const leadAngle = aim;
              const step = Math.min(0.025, Math.atan2(HIT_R * 0.6, Math.max(80, dist)));
              const selfPred = me; // 保守：始终用当前自身位置判定自伤
              const evalAngle = a => {
                const b = {
                  x: me.x + Math.cos(a) * (TANK_R + 8),
                  y: me.y + Math.sin(a) * (TANK_R + 8),
                  vx: Math.cos(a) * CFG.bulletSpeed,
                  vy: Math.sin(a) * CFG.bulletSpeed,
                  bouncesLeft: CFG.bulletBounces,
                  bounceImmune: 0
                };
                const r = simulate(b, state, wallRects, centerRects, me, enemy, { vx: 0, vy: 0 },
                  Math.ceil(CFG.bulletLifetime / SIM_DT));
                return { angle: a, time: r.time, bounces: r.bounces, ok: r.safe && r.hitEnemy };
              };
              const better = (a, b) => {
                if (!b) return true;
                if (Math.abs(a.time - b.time) > 0.05) return a.time < b.time;
                return a.bounces < b.bounces;
              };
              let bestDirect = null;
              for (let off = -0.45; off <= 0.451; off += step) {
                const c = evalAngle(aim + off);
                if (c.ok && c.bounces === 0 && better(c, bestDirect)) bestDirect = c;
              }
              const chosen = bestDirect; // 仅发射无反弹安全直线弹道，杜绝反弹自伤
              if (chosen) {
                aim = chosen.angle;
                fire = true;
                lastFire = state.time;
              }
            }
            return { moveAngle: bestAngle, aim, fire };
          } catch (err) {
            return {}; // 纯决策兜底
          }
        }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
