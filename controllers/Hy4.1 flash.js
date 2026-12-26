(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};
  const CFG = TA.CONFIG;

  // Hy4.1 flash v4：全时域弹道硬规避 + 横移走位 + 直射/反弹解搜索 + 激光拾取适配
  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
  const angleDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const BULLET_R = CFG.bulletRadius;
  const TANK_R = CFG.tankRadius;
  const HIT_R = BULLET_R + TANK_R;
  const SIM_DT = 1 / (CFG.tickRate * 2); // 与引擎同构：1/120 s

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
  function advanceBullet(b, state, wallRects) {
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
    if (hitRect) {
      if (b.bouncesLeft <= 0) return false;
      const n = pushOut(b, hitRect, BULLET_R);
      if (Math.abs(n.nx) > Math.abs(n.ny)) b.vx = -b.vx;
      else b.vy = -b.vy;
      if (b.bounceImmune <= 0) { b.bouncesLeft -= 1; b.bounceImmune = CFG.bounceImmune; }
    }
    return true;
  }

  function simulate(b, state, wallRects, self, enemy, maxSteps, ev, predCap) {
    for (let i = 0; i < maxSteps; i++) {
      if (!advanceBullet(b, state, wallRects)) break;
      const t = (i + 1) * SIM_DT;
      if ((b.x - self.x) ** 2 + (b.y - self.y) ** 2 <= HIT_R * HIT_R) {
        return { safe: false, hitEnemy: false, time: t, bounces: 0 };
      }
      if (enemy) {
        const pt = Math.min(t, predCap || 0);
        const ex = clamp(enemy.x + (ev ? ev.vx : 0) * pt, TANK_R, CFG.arenaWidth - TANK_R);
        const ey = clamp(enemy.y + (ev ? ev.vy : 0) * pt, TANK_R, CFG.arenaHeight - TANK_R);
        if ((b.x - enemy.x) ** 2 + (b.y - enemy.y) ** 2 <= HIT_R * HIT_R ||
            (b.x - ex) ** 2 + (b.y - ey) ** 2 <= (HIT_R - 1.5) ** 2) {
          return { safe: true, hitEnemy: true, time: t,
            bounces: CFG.bulletBounces - b.bouncesLeft };
        }
      }
    }
    return { safe: true, hitEnemy: false, time: Infinity, bounces: 0 };
  }

  // 全时域子弹轨迹采样（含反弹），每 1/60 s 一点，用于硬规避
  function samplePath(b, state, wallRects, horizon) {
    const sim = { ...b, bounceImmune: b.bounceImmune || 0 };
    const pts = [];
    const steps = Math.ceil(horizon / SIM_DT);
    for (let i = 0; i < steps; i++) {
      if (!advanceBullet(sim, state, wallRects)) break;
      if (i % 2 === 1) pts.push({ t: (i + 1) * SIM_DT, x: sim.x, y: sim.y });
    }
    return pts;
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

  // 网格流场：从目标格做一次 BFS，得到每格朝目标的可行下一步方向
  function segClear(x1, y1, x2, y2, wallRects) {
    for (let i = 0; i <= 6; i++) {
      const t = i / 6;
      const x = x1 + (x2 - x1) * t, y = y1 + (y2 - y1) * t;
      for (const r of wallRects) if (circleRectHit(x, y, TANK_R + 1, r)) return false;
    }
    return true;
  }
  function buildFlow(targetX, targetY, wallRects) {
    const C = CFG.COLS, R = CFG.ROWS, CELL = CFG.CELL;
    const gx = clamp(Math.floor(targetX / CELL), 0, C - 1);
    const gy = clamp(Math.floor(targetY / CELL), 0, R - 1);
    const dirs = Array.from({ length: R }, () => Array(C).fill(null));
    const q = [[gx, gy]];
    dirs[gy][gx] = 'done';
    const nb = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
    for (let head = 0; head < q.length; head++) {
      const [cx, cy] = q[head];
      const x1 = (cx + 0.5) * CELL, y1 = (cy + 0.5) * CELL;
      for (const [dx, dy] of nb) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || nx >= C || ny < 0 || ny >= R || dirs[ny][nx] !== null) continue;
        const x2 = (nx + 0.5) * CELL, y2 = (ny + 0.5) * CELL;
        if (!segClear(x1, y1, x2, y2, wallRects)) continue;
        dirs[ny][nx] = Math.atan2(y1 - y2, x1 - x2); // 从 (nx,ny) 走向 (cx,cy)
        q.push([nx, ny]);
      }
    }
    return dirs;
  }

  TA.registerController({
    id: 'ai',
    name: 'Hy4.1 flash',
    color: '#ff8a4c',
    movementMode: 'free',
    create() {
      let wallRects = null;
      let lastFire = -10, lastFireTick = -999, lastBankTick = -100, lastMove = 0, lockMove = null;
      let prevPos = new Map(), evSmooth = { vx: 0, vy: 0 };
      let flowCache = { key: '', dirs: null };
      let pickupFlowCache = { key: '', dirs: null };

      return {
        decide(state) {
          try {
            if (!wallRects) {
              wallRects = buildWallRects(state.walls);
            }
            const forcedMove = lockMove; lockMove = null;
            const me = state.self;
            const z = state.safeZone;
            const zcx = z.x + z.w / 2, zcy = z.y + z.h / 2;
            const enemies = state.tanks.filter(t => t.alive && t.id !== me.id)
              .sort((a, b) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y));
            const enemy = enemies[0] || null;
            const distEnemy = enemy ? Math.hypot(enemy.x - me.x, enemy.y - me.y) : 999;
            let ev = { vx: 0, vy: 0 };
            if (enemy) {
              const q = prevPos.get(enemy.id);
              const d = q ? state.time - q.time : 0;
              if (d > 1e-6) {
                ev = { vx: evSmooth.vx * 0.4 + clamp((enemy.x - q.x) / d, -CFG.tankSpeed, CFG.tankSpeed) * 0.6,
                       vy: evSmooth.vy * 0.4 + clamp((enemy.y - q.y) / d, -CFG.tankSpeed, CFG.tankSpeed) * 0.6 };
                evSmooth = ev;
              }
            }
            prevPos.clear();
            for (const t of state.tanks) prevPos.set(t.id, { x: t.x, y: t.y, time: state.time });
            const toEnemy = enemy ? Math.atan2(enemy.y - me.y, enemy.x - me.x) : lastMove;

            // 激光拾取物：仅在安全区内且无 laserCharges 时顺路争取
            const pickups = Array.isArray(state.pickups) ? state.pickups : [];
            let pickup = null, pickupDist = 999;
            if (!(me.laserCharges > 0)) {
              for (const p of pickups) {
                if (p.x < z.x || p.x > z.x + z.w || p.y < z.y || p.y > z.y + z.h) continue;
                const d = Math.hypot(p.x - me.x, p.y - me.y);
                if (d < pickupDist) { pickupDist = d; pickup = p; }
              }
            }
            let pickupDir = null;
            if (pickup) {
              const pKey = `${Math.floor(pickup.x / CFG.CELL)},${Math.floor(pickup.y / CFG.CELL)}`;
              if (pickupFlowCache.key !== pKey) {
                pickupFlowCache = { key: pKey, dirs: buildFlow(pickup.x, pickup.y, wallRects) };
              }
              const pgx = clamp(Math.floor(me.x / CFG.CELL), 0, CFG.COLS - 1);
              const pgy = clamp(Math.floor(me.y / CFG.CELL), 0, CFG.ROWS - 1);
              const d = pickupFlowCache.dirs[pgy][pgx];
              pickupDir = typeof d === 'number' ? d : Math.atan2(pickup.y - me.y, pickup.x - me.x);
            }

            // 采样所有可见子弹未来 1.0 s 轨迹（覆盖 420 px 对射全程）
            const paths = [];
            for (const b of state.bullets) {
              if (Math.hypot(b.x - me.x, b.y - me.y) > 680) continue;
              const pts = samplePath(b, state, wallRects, 1.5);
              if (pts.length) paths.push({ pts, own: b.ownerId === me.id });
            }

            const distToEdge = Math.min(me.x - z.x, z.x + z.w - me.x, me.y - z.y, z.y + z.h - me.y);
            const outside = distToEdge < 36;
            // 仅在区外或「正在收缩且距边 <1.2s」时回区，避免中心安全区内被回区锁死
            const zoneUrgent = outside ||
              (state.zonePhase === 'shrink' && distToEdge / CFG.tankSpeed < 1.2);
            const tGx = clamp(Math.floor(zcx / CFG.CELL), 0, CFG.COLS - 1);
            const tGy = clamp(Math.floor(zcy / CFG.CELL), 0, CFG.ROWS - 1);
            const fKey = `${tGx},${tGy}`;
            if (flowCache.key !== fKey) flowCache = { key: fKey, dirs: buildFlow(zcx, zcy, wallRects) };
            const myGx = clamp(Math.floor(me.x / CFG.CELL), 0, CFG.COLS - 1);
            const myGy = clamp(Math.floor(me.y / CFG.CELL), 0, CFG.ROWS - 1);
            const flowDir = flowCache.dirs[myGy][myGx];
            const goalAngle = zoneUrgent
              ? (typeof flowDir === 'number' ? flowDir : Math.atan2(zcy - me.y, zcx - me.x))
              : toEnemy;

            // 1. 移动决策：弹道硬规避 > 避墙/安全区 > 横移走位
            let bestAngle = lastMove, bestScore = -Infinity;
            for (let k = 0; k < 16; k++) {
              const a = k * Math.PI / 8;
              const vx = Math.cos(a), vy = Math.sin(a);
              const px = me.x + vx * 44, py = me.y + vy * 44;
              let s = 0;
              // 12px 分段采样，避免跳过 11px 薄墙导致顶墙卡死
              let wallHit = false;
              for (const d of [12, 24, 36, 48]) {
                const tx = me.x + vx * d, ty = me.y + vy * d;
                if (tx < TANK_R + 6 || tx > CFG.arenaWidth - TANK_R - 6 ||
                    ty < TANK_R + 6 || ty > CFG.arenaHeight - TANK_R - 6 ||
                    tankBlocked(tx, ty, wallRects)) { wallHit = true; break; }
              }
              if (wallHit) s -= 1000;
              const pz = me.x + vx * 90, pzy = me.y + vy * 90;
              if (pz < z.x + 10 || pz > z.x + z.w - 10 || pzy < z.y + 10 || pzy > z.y + z.h - 10) s -= 60;

              // 硬规避：沿 a 移动的未来轨迹与任一子弹轨迹距离小于命中阈值则否决
              let danger = false;
              const recentFire = state.tick - lastFireTick <= 9;
              for (const path of paths) {
                const safeR2 = (recentFire && path.own) ? (HIT_R + 12) ** 2 : (HIT_R + 7) ** 2;
                for (const pt of path.pts) {
                  const sx = me.x + vx * CFG.tankSpeed * pt.t;
                  const sy = me.y + vy * CFG.tankSpeed * pt.t;
                  if ((sx - pt.x) ** 2 + (sy - pt.y) ** 2 < safeR2) { danger = true; break; }
                }
                if (danger) break;
              }
              if (danger) s -= (outside ? 2000 : 10000);

              if (zoneUrgent) s += Math.cos(angleDiff(a, goalAngle)) * (outside ? 200 : 90);
              else {
                s += Math.abs(Math.sin(angleDiff(a, toEnemy))) * 20; // 横移为主，避免迎弹直线
                if (distEnemy > 340) s += Math.cos(angleDiff(a, toEnemy)) * 12;
                else if (distEnemy < 130) s += Math.cos(angleDiff(a, toEnemy + Math.PI)) * 42;
                if (pickup && pickupDir !== null) {
                  // 流场导航到拾取物，权重高于横移/射界，低于硬规避/避墙/回区
                  s += Math.cos(angleDiff(a, pickupDir)) * (55 + 15 * (1 - Math.min(1, pickupDist / 600)));
                }
              }
              if (enemy && s > -50 && lineClear(px, py, enemy.x, enemy.y, wallRects)) s += 20;
              s += Math.cos(angleDiff(a, lastMove)) * 3;
              if (s > bestScore) { bestScore = s; bestAngle = a; }
            }
            // 开火后一拍保持移动方向，避免变向撞上自己刚发射的弹
            if (forcedMove !== null) bestAngle = forcedMove;
            lastMove = bestAngle;

            // 2. 瞄准与射击：直射优先 + 节流全周反弹解，严格自伤校验
            const ownBulletNear = state.bullets.some(b => b.ownerId === me.id &&
              Math.hypot(b.x - me.x, b.y - me.y) < 80 &&
              ((me.x - b.x) * b.vx + (me.y - b.y) * b.vy) > 0);
            const hasLaser = (me.laserCharges || 0) > 0;
            const ammoKeep = !hasLaser && me.ammo === 1 && enemy && me.hp > enemy.hp;
            const ready = (me.ammo > 0 || hasLaser) && !ammoKeep && !ownBulletNear &&
                          state.time - lastFire >= CFG.fireCooldown + 0.03;
            let aim = toEnemy;
            let fire = false;
            if (ready && enemy) {
              const step = Math.min(0.02, Math.atan2(HIT_R * 0.6, Math.max(80, distEnemy)));
              const evalAngle = a => {
                // 禁止贴墙开火：炮口前方 96px 内遇墙极易反弹自伤
                const mx = me.x + Math.cos(a) * (TANK_R + 8);
                const my = me.y + Math.sin(a) * (TANK_R + 8);
                let nearWall = false;
                for (let d = 12; d <= 96 && !nearWall; d += 12) {
                  const tx = mx + Math.cos(a) * d, ty = my + Math.sin(a) * d;
                  for (const r of wallRects) {
                    if (circleRectHit(tx, ty, BULLET_R + 2, r)) { nearWall = true; break; }
                  }
                }
                if (nearWall) return { angle: a, ok: false, bounces: 0, time: Infinity, cost: Infinity };
                const b = {
                  x: me.x + Math.cos(a) * (TANK_R + 8),
                  y: me.y + Math.sin(a) * (TANK_R + 8),
                  vx: Math.cos(a) * CFG.bulletSpeed,
                  vy: Math.sin(a) * CFG.bulletSpeed,
                  bouncesLeft: CFG.bulletBounces,
                  bounceImmune: 0
                };
                const simSelf = hasLaser
                  ? { x: me.x + Math.cos(bestAngle) * CFG.tankSpeed / CFG.tickRate,
                      y: me.y + Math.sin(bestAngle) * CFG.tankSpeed / CFG.tickRate }
                  : me;
                const r = simulate(b, state, wallRects, simSelf, enemy,
                  Math.ceil(CFG.bulletLifetime / SIM_DT), ev, 1.2);
                return { angle: a, ok: r.safe && r.hitEnemy,
                  bounces: CFG.bulletBounces - b.bouncesLeft, time: r.time };
              };
              let best = null;
              const consider = c => {
                // 激光瞬时且不耗弹药，适度放宽时间门槛；普通子弹规则不变
                const limitT = hasLaser ? (c.bounces > 0 ? 1.6 : 1.2)
                                        : (c.bounces > 0 ? 1.3 : 1.0);
                if (!c.ok || c.bounces > (hasLaser ? 1 : 2) || c.time > limitT) return;
                const cost = c.time * (c.bounces > 0 ? 0.75 : 1);
                if (!best || cost < best.cost - 0.03 ||
                    (Math.abs(cost - best.cost) <= 0.03 && c.bounces < best.bounces)) {
                  best = { ...c, cost };
                }
              };
              for (let off = -0.45; off <= 0.451; off += step) consider(evalAngle(aim + off));
              if (state.tick - lastBankTick >= 2) {
                lastBankTick = state.tick;
                for (let k = 0; k < 72; k++) consider(evalAngle(k * Math.PI / 36));
              }
              if (best) {
                // 开火后自身轨迹前瞻：确保不会撞上这颗新弹的反弹路径
                const nb = {
                  x: me.x + Math.cos(best.angle) * (TANK_R + 8),
                  y: me.y + Math.sin(best.angle) * (TANK_R + 8),
                  vx: Math.cos(best.angle) * CFG.bulletSpeed,
                  vy: Math.sin(best.angle) * CFG.bulletSpeed,
                  bouncesLeft: CFG.bulletBounces, bounceImmune: 0
                };
                // 激光瞬时完成，发射后移动不会再撞上它，仅普通子弹需前瞻自身轨迹
                let selfDanger = false;
                if (!hasLaser) {
                  const pts = samplePath(nb, state, wallRects, 0.9);
                  const mvx = Math.cos(bestAngle), mvy = Math.sin(bestAngle);
                  const sr2 = (HIT_R + 4) ** 2;
                  for (const pt of pts) {
                    const sx = me.x + mvx * CFG.tankSpeed * pt.t;
                    const sy = me.y + mvy * CFG.tankSpeed * pt.t;
                    if ((sx - pt.x) ** 2 + (sy - pt.y) ** 2 <= sr2) { selfDanger = true; break; }
                  }
                }
                if (!selfDanger) {
                  aim = best.angle;
                  fire = true;
                  lastFire = state.time;
                  lastFireTick = state.tick;
                  if (!hasLaser) lockMove = bestAngle;
                }
              }
            }
            return { moveAngle: bestAngle, aim, fire };
          } catch (err) {
            return {};
          }
        }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
