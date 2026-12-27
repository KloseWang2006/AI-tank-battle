(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};
  const CFG = TA.CONFIG;

  // DeepSeek-V4.1-Flash：确定性计算型 · 零自伤 · 安全区纪律 · 防守反击
  // 依据《DeepSeek-V4.1-Flash-策略.md》实现；所有数值实时读取 state/config。

  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
  const TAU = Math.PI * 2;
  const angleDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

  const TANK_R = CFG.tankRadius;           // 15
  const BULLET_R = CFG.bulletRadius;       // 4
  const HIT_R = TANK_R + BULLET_R;         // 19
  const HIT_R2 = HIT_R * HIT_R;
  const MUZZLE = TANK_R + 8;               // 23
  const WALL_HALF = CFG.wallThick / 2;     // 5.5
  const CELL = CFG.CELL || 80;
  const COLS = CFG.COLS || 12;
  const ROWS = CFG.ROWS || 8;
  const ARENA_W = CFG.arenaWidth || 960;
  const ARENA_H = CFG.arenaHeight || 640;
  const TICK_DT = 1 / (CFG.tickRate || 60);
  const SUB_DT = TICK_DT / 2;
  const BULLET_LIFETIME = CFG.bulletLifetime || 3.0;
  const IMMUNE_TIME = CFG.bounceImmune || 0.05;
  const FIRE_COOLDOWN = CFG.fireCooldown || 0.4;
  const CZ_BORDER = (CFG.centerZone && CFG.centerZone.borderThick) || 6;
  const ZONES = CFG.safeZones || [
    { wait: 12, shrink: 10, grid: [1, 1, 10, 6] },
    { wait: 12, shrink: 10, grid: [3, 2, 6, 4] },
    { wait: 12, shrink: 10, grid: [4, 3, 4, 2] },
    { wait: 12, shrink: 10, grid: [5, 3, 2, 2] }
  ];
  const PICKUP_DEF = CFG.pickup || {};
  const PICKUP_RADIUS = PICKUP_DEF.radius || 15;
  const MAX_LASER = PICKUP_DEF.maxLaserCharges || 1;
  const PICKUP_REACH = TANK_R + PICKUP_RADIUS; // 30

  function circleRectHit(cx, cy, r, rect) {
    const nx = clamp(cx, rect.x1, rect.x2), ny = clamp(cy, rect.y1, rect.y2);
    const dx = cx - nx, dy = cy - ny;
    return dx * dx + dy * dy < r * r;
  }

  function pushOutOfRectInto(body, rect, r, out) {
    const nx = clamp(body.x, rect.x1, rect.x2), ny = clamp(body.y, rect.y1, rect.y2);
    const dx = body.x - nx, dy = body.y - ny;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < 1e-6) {
      const dl = body.x - rect.x1, dr = rect.x2 - body.x;
      const dt = body.y - rect.y1, db = rect.y2 - body.y;
      const m = Math.min(dl, dr, dt, db);
      if (m === dl) { body.x = rect.x1 - r - 0.5; out.nx = -1; out.ny = 0; return; }
      if (m === dr) { body.x = rect.x2 + r + 0.5; out.nx = 1; out.ny = 0; return; }
      if (m === dt) { body.y = rect.y1 - r - 0.5; out.nx = 0; out.ny = -1; return; }
      body.y = rect.y2 + r + 0.5; out.nx = 0; out.ny = 1; return;
    }
    const ux = dx / d, uy = dy / d;
    body.x = nx + ux * (r + 0.5);
    body.y = ny + uy * (r + 0.5);
    out.nx = ux; out.ny = uy;
  }

  function buildWallIndex(walls) {
    const rects = walls.map(w => w.y1 === w.y2
      ? { x1: Math.min(w.x1, w.x2), y1: w.y1 - WALL_HALF, x2: Math.max(w.x1, w.x2), y2: w.y1 + WALL_HALF }
      : { x1: w.x1 - WALL_HALF, y1: Math.min(w.y1, w.y2), x2: w.x1 + WALL_HALF, y2: Math.max(w.y1, w.y2) });
    const buckets = new Array(COLS * ROWS);
    for (let i = 0; i < buckets.length; i++) buckets[i] = [];
    const MARGIN = 24;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const c0 = clamp(Math.floor((r.x1 - MARGIN) / CELL), 0, COLS - 1);
      const c1 = clamp(Math.floor((r.x2 + MARGIN) / CELL), 0, COLS - 1);
      const r0 = clamp(Math.floor((r.y1 - MARGIN) / CELL), 0, ROWS - 1);
      const r1 = clamp(Math.floor((r.y2 + MARGIN) / CELL), 0, ROWS - 1);
      for (let ry = r0; ry <= r1; ry++) for (let cx = c0; cx <= c1; cx++) buckets[ry * COLS + cx].push(i);
    }
    const vBlock = Array.from({ length: COLS + 1 }, () => new Uint8Array(ROWS));
    const hBlock = Array.from({ length: ROWS + 1 }, () => new Uint8Array(COLS));
    for (const w of walls) {
      if (w.y1 === w.y2) {
        const gy = Math.round(w.y1 / CELL), x0 = Math.round(Math.min(w.x1, w.x2) / CELL);
        if (gy > 0 && gy < ROWS && x0 >= 0 && x0 < COLS) hBlock[gy][x0] = 1;
      } else {
        const gx = Math.round(w.x1 / CELL), y0 = Math.round(Math.min(w.y1, w.y2) / CELL);
        if (gx > 0 && gx < COLS && y0 >= 0 && y0 < ROWS) vBlock[gx][y0] = 1;
      }
    }
    return { rects, buckets, vBlock, hBlock };
  }

  function findWallRect(wi, x, y, r) {
    const cx = clamp(Math.floor(x / CELL), 0, COLS - 1);
    const cy = clamp(Math.floor(y / CELL), 0, ROWS - 1);
    const b = wi.buckets[cy * COLS + cx];
    for (let i = 0; i < b.length; i++) {
      const rect = wi.rects[b[i]];
      if (circleRectHit(x, y, r, rect)) return rect;
    }
    return null;
  }

  function clearanceAt(wi, x, y) {
    let best = Infinity;
    const rects = wi.rects;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const dx = x < r.x1 ? r.x1 - x : (x > r.x2 ? x - r.x2 : 0);
      const dy = y < r.y1 ? r.y1 - y : (y > r.y2 ? y - r.y2 : 0);
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < best) best = d;
    }
    return best;
  }

  function buildCenterRects(cz) {
    const c = CZ_BORDER / 2;
    return [
      { x1: cz.x, y1: cz.y - c, x2: cz.x + cz.w, y2: cz.y + c, side: 'top' },
      { x1: cz.x, y1: cz.y + cz.h - c, x2: cz.x + cz.w, y2: cz.y + cz.h + c, side: 'bottom' },
      { x1: cz.x - c, y1: cz.y, x2: cz.x + c, y2: cz.y + cz.h, side: 'left' },
      { x1: cz.x + cz.w - c, y1: cz.y, x2: cz.x + cz.w + c, y2: cz.y + cz.h, side: 'right' }
    ];
  }

  const insideCZ = (x, y, cz) => x >= cz.x && x <= cz.x + cz.w && y >= cz.y && y <= cz.y + cz.h;
  const zoneMargin = (x, y, z) => Math.min(x - z.x, z.x + z.w - x, y - z.y, z.y + z.h - y);
  const inArena = (x, y, m) => x >= m && x <= ARENA_W - m && y >= m && y <= ARENA_H - m;

  function insetRect(r, m) {
    const x = r.x + m, y = r.y + m, w = r.w - m * 2, h = r.h - m * 2;
    if (w < 1 || h < 1) return { x: r.x + r.w / 2, y: r.y + r.h / 2, w: 0, h: 0 };
    return { x, y, w, h };
  }
  function distToRect(x, y, r) {
    const dx = x < r.x ? r.x - x : (x > r.x + r.w ? x - (r.x + r.w) : 0);
    const dy = y < r.y ? r.y - y : (y > r.y + r.h ? y - (r.y + r.h) : 0);
    return Math.sqrt(dx * dx + dy * dy);
  }
  function clampToRect(x, y, r) {
    return { x: clamp(x, r.x, r.x + r.w), y: clamp(y, r.y, r.y + r.h) };
  }
  function rectFromGrid(g) {
    return { x: g[0] * CELL, y: g[1] * CELL, w: g[2] * CELL, h: g[3] * CELL };
  }

  // 按规则阶段表预测任意时刻的安全区矩形（与引擎同构；仅用于拾取物到达时是否仍在圈内的判断）
  function zoneRectAt(t) {
    let cur = rectFromGrid(CFG.initialZoneGrid || [0, 0, COLS, ROWS]);
    let tt = t;
    for (let i = 0; i < ZONES.length; i++) {
      const zn = ZONES[i];
      const wait = zn.wait || 0, shrink = zn.shrink || 0;
      const target = rectFromGrid(zn.grid);
      if (tt < wait) return cur;
      tt -= wait;
      if (tt < shrink) {
        const pr = shrink > 0 ? tt / shrink : 1;
        return {
          x: cur.x + (target.x - cur.x) * pr, y: cur.y + (target.y - cur.y) * pr,
          w: cur.w + (target.w - cur.w) * pr, h: cur.h + (target.h - cur.h) * pr
        };
      }
      tt -= shrink;
      cur = target;
    }
    return cur;
  }

  const leadBodyTmp = { x: 0, y: 0 };
  const leadOutTmp = { nx: 0, ny: 0 };
  const LEAD_TICKS = 150; // 2.5 s 目标运动预测

  // 预测目标运动轨迹：按引擎同 tick 步长推进（2.25 px/tick），含边界与墙体滑动推出近似
  function buildLeadPath(wi, tk, vx, vy, ticks) {
    const xs = new Float32Array(ticks), ys = new Float32Array(ticks);
    let x = tk.x, y = tk.y, cvx = vx, cvy = vy;
    const rects = wi.rects;
    for (let i = 0; i < ticks; i++) {
      x += cvx * TICK_DT; y += cvy * TICK_DT;
      if (x < TANK_R) { x = TANK_R; if (cvx < 0) cvx = 0; }
      else if (x > ARENA_W - TANK_R) { x = ARENA_W - TANK_R; if (cvx > 0) cvx = 0; }
      if (y < TANK_R) { y = TANK_R; if (cvy < 0) cvy = 0; }
      else if (y > ARENA_H - TANK_R) { y = ARENA_H - TANK_R; if (cvy > 0) cvy = 0; }
      if (cvx !== 0 || cvy !== 0 || i === 0) {
        for (let it = 0; it < 2; it++) {
          let pushed = false;
          for (let k = 0; k < rects.length; k++) {
            const r = rects[k];
            if (x < r.x1 - TANK_R || x > r.x2 + TANK_R || y < r.y1 - TANK_R || y > r.y2 + TANK_R) continue;
            if (!circleRectHit(x, y, TANK_R, r)) continue;
            leadBodyTmp.x = x; leadBodyTmp.y = y;
            pushOutOfRectInto(leadBodyTmp, r, TANK_R, leadOutTmp);
            x = leadBodyTmp.x; y = leadBodyTmp.y;
            const dot = cvx * leadOutTmp.nx + cvy * leadOutTmp.ny;
            if (dot < 0) { cvx -= dot * leadOutTmp.nx; cvy -= dot * leadOutTmp.ny; }
            pushed = true;
          }
          if (!pushed) break;
        }
        if (cvx < TANK_R * 0.05 && cvx > -TANK_R * 0.05) cvx = 0;
        if (cvy < TANK_R * 0.05 && cvy > -TANK_R * 0.05) cvy = 0;
        if (cvx === 0 && cvy === 0) {
          for (let j = i + 1; j < ticks; j++) { xs[j] = x; ys[j] = y; }
          if (i === 0) { xs[0] = x; ys[0] = y; }
          break;
        }
      }
      xs[i] = x; ys[i] = y;
    }
    return { xs, ys, n: ticks };
  }

  // 与引擎同构的子弹推进：每 tick 2 个子步（1/120 s），逐 tick 扣减弹射免疫。
  function runBullet(sim, x, y, vx, vy, bouncesLeft, immune, maxTime, withTanks, onStep) {
    const W = sim.W, H = sim.H, wi = sim.wallIdx, centerRects = sim.centerRects;
    const cz = sim.cz, active = sim.active;
    const maxTicks = Math.ceil(maxTime / TICK_DT);
    const body = { x: 0, y: 0 };
    const outN = { nx: 0, ny: 0 };
    let life = 0;
    for (let tick = 1; tick <= maxTicks; tick++) {
      life += TICK_DT;
      if (life >= sim.lifetime - 1e-9) return null;
      immune = Math.max(0, immune - TICK_DT);
      for (let s = 0; s < 2; s++) {
        const prevX = x, prevY = y;
        x += vx * SUB_DT; y += vy * SUB_DT;
        let hitBound = false;
        if (x < BULLET_R) { x = BULLET_R; vx = Math.abs(vx); hitBound = true; }
        else if (x > W - BULLET_R) { x = W - BULLET_R; vx = -Math.abs(vx); hitBound = true; }
        if (y < BULLET_R) { y = BULLET_R; vy = Math.abs(vy); hitBound = true; }
        else if (y > H - BULLET_R) { y = H - BULLET_R; vy = -Math.abs(vy); hitBound = true; }
        if (hitBound) {
          if (bouncesLeft <= 0) return null;
          if (immune <= 0) { bouncesLeft--; immune = sim.immuneTime; }
        }
        let hr = findWallRect(wi, x, y, BULLET_R);
        if (!hr && active && prevX >= cz.x && prevX <= cz.x + cz.w && prevY >= cz.y && prevY <= cz.y + cz.h) {
          for (let ci = 0; ci < centerRects.length; ci++) {
            const r = centerRects[ci];
            if (!circleRectHit(x, y, BULLET_R, r)) continue;
            const outward = (r.side === 'left' && vx < 0) || (r.side === 'right' && vx > 0) ||
                            (r.side === 'top' && vy < 0) || (r.side === 'bottom' && vy > 0);
            if (outward) { hr = r; break; }
          }
        }
        if (hr) {
          if (bouncesLeft <= 0) return null;
          body.x = x; body.y = y;
          pushOutOfRectInto(body, hr, BULLET_R, outN);
          x = body.x; y = body.y;
          if (Math.abs(outN.nx) > Math.abs(outN.ny)) vx = -vx; else vy = -vy;
          if (immune <= 0) { bouncesLeft--; immune = sim.immuneTime; }
        }
        const t = (tick - 1) * TICK_DT + (s + 1) * SUB_DT;
        if (withTanks) {
          const tanks = sim.tanks;
          for (let ti = 0; ti < tanks.length; ti++) {
            const tk = tanks[ti];
            if (!tk.alive) continue;
            let tx = tk.x, ty = tk.y;
            if (tk.lead) {
              const idx = tick - 1;
              const n = tk.lead.n;
              if (idx < n) { tx = tk.lead.xs[idx]; ty = tk.lead.ys[idx]; }
              else { tx = tk.lead.xs[n - 1]; ty = tk.lead.ys[n - 1]; }
            }
            const ddx = x - tx, ddy = y - ty;
            if (ddx * ddx + ddy * ddy <= HIT_R2) {
              return { hitId: tk.id, t, x, y, bouncesUsed: sim.bouncesInit - bouncesLeft };
            }
          }
        }
        if (onStep) {
          const cont = onStep(x, y, t);
          if (cont === false) return null;
        }
      }
    }
    return null;
  }

  function traceShotAngle(sim, angle, maxTime) {
    const me = sim.me;
    const c = Math.cos(angle), s = Math.sin(angle);
    return runBullet(sim, me.x + c * MUZZLE, me.y + s * MUZZLE, c * sim.bs, s * sim.bs,
      sim.bouncesInit, 0, maxTime, true, null);
  }

  function lineClearWalls(wi, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const d = Math.hypot(dx, dy);
    const steps = Math.ceil(d / 10);
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      if (findWallRect(wi, x1 + dx * t, y1 + dy * t, BULLET_R)) return false;
    }
    return true;
  }

  // 局部机动自由度：8 个方向 0.6 s 内不被墙/边界阻挡的方向数（用于识别死胡同/口袋，不要求能到达安全区）
  function openDirCount(wi, x, y, speed) {
    let count = 0;
    for (let k = 0; k < 8; k++) {
      const a = k * Math.PI / 4, ux = Math.cos(a), uy = Math.sin(a);
      let ok = true;
      for (let j = 1; j <= 4; j++) {
        const t = j * 0.15;
        const px = x + ux * speed * t, py = y + uy * speed * t;
        if (!inArena(px, py, TANK_R + 2) || findWallRect(wi, px, py, TANK_R + 2)) { ok = false; break; }
      }
      if (ok) count++;
    }
    return count;
  }

  // 墙体镜像线：把每段墙的碰撞中心线表示为水平/垂直直线段（用于反弹弹道的镜像几何求解）
  function buildWallLines(wi) {
    const lines = [];
    for (let i = 0; i < wi.rects.length; i++) {
      const r = wi.rects[i];
      if (r.y2 - r.y1 < r.x2 - r.x1) {
        lines.push({ h: true, c: (r.y1 + r.y2) / 2, lo: r.x1, hi: r.x2 });
      } else {
        lines.push({ h: false, c: (r.x1 + r.x2) / 2, lo: r.y1, hi: r.y2 });
      }
    }
    // 场地边界（子弹中心在 BULLET_R 处反弹）
    lines.push({ h: true, c: BULLET_R, lo: 0, hi: ARENA_W });
    lines.push({ h: true, c: ARENA_H - BULLET_R, lo: 0, hi: ARENA_W });
    lines.push({ h: false, c: BULLET_R, lo: 0, hi: ARENA_H });
    lines.push({ h: false, c: ARENA_W - BULLET_R, lo: 0, hi: ARENA_H });
    return lines;
  }

  // 镜像几何求反弹候选角：1 次反弹对每面墙镜像目标；2 次反弹做两次展开（仅用于击杀窗口）
  // 同时输出反弹点，供调用方做线段遮挡预判
  function collectBankAngles(lines, mx, my, tx, ty, maxLen, out, secondPass) {
    const L = lines.length;
    if (!secondPass) {
      for (let i = 0; i < L; i++) {
        const ln = lines[i];
        if (ln.h) {
          const ry = 2 * ln.c - ty;
          const dy = ry - my;
          if (Math.abs(dy) < 1e-6) continue;
          const t = (ln.c - my) / dy;
          if (t <= 0.02 || t >= 1) continue;
          const ix = mx + (tx - mx) * t;
          if (ix < ln.lo - 1 || ix > ln.hi + 1) continue;
          const len = Math.sqrt((tx - mx) * (tx - mx) + dy * dy);
          if (len > maxLen || len < 30) continue;
          out.push({ a: Math.atan2(dy, tx - mx), len, px: ix, py: ln.c, qx: undefined, qy: undefined });
        } else {
          const rx = 2 * ln.c - tx;
          const dx = rx - mx;
          if (Math.abs(dx) < 1e-6) continue;
          const t = (ln.c - mx) / dx;
          if (t <= 0.02 || t >= 1) continue;
          const iy = my + (ty - my) * t;
          if (iy < ln.lo - 1 || iy > ln.hi + 1) continue;
          const len = Math.sqrt(dx * dx + (ty - my) * (ty - my));
          if (len > maxLen || len < 30) continue;
          out.push({ a: Math.atan2(ty - my, dx), len, px: ln.c, py: iy, qx: undefined, qy: undefined });
        }
      }
    } else {
      for (let i2 = 0; i2 < L; i2++) {
        const l2 = lines[i2];
        const t1x = l2.h ? tx : 2 * l2.c - tx;
        const t1y = l2.h ? 2 * l2.c - ty : ty;
        for (let i1 = 0; i1 < L; i1++) {
          if (i1 === i2) continue;
          const l1 = lines[i1];
          const t2x = l1.h ? t1x : 2 * l1.c - t1x;
          const t2y = l1.h ? 2 * l1.c - t1y : t1y;
          const dx = t2x - mx, dy = t2y - my;
          let tA;
          if (l1.h) { if (Math.abs(dy) < 1e-6) continue; tA = (l1.c - my) / dy; }
          else { if (Math.abs(dx) < 1e-6) continue; tA = (l1.c - mx) / dx; }
          if (tA <= 0.02 || tA >= 1) continue;
          const p1u = l1.h ? mx + dx * tA : my + dy * tA;
          if (p1u < l1.lo - 1 || p1u > l1.hi + 1) continue;
          const p1x = l1.h ? p1u : l1.c, p1y = l1.h ? l1.c : p1u;
          const ex = t1x - p1x, ey = t1y - p1y;
          let tB;
          if (l2.h) { if (Math.abs(ey) < 1e-6) continue; tB = (l2.c - p1y) / ey; }
          else { if (Math.abs(ex) < 1e-6) continue; tB = (l2.c - p1x) / ex; }
          if (tB <= 0.001 || tB >= 1) continue;
          const p2u = l2.h ? p1x + ex * tB : p1y + ey * tB;
          if (p2u < l2.lo - 1 || p2u > l2.hi + 1) continue;
          const len = Math.sqrt(dx * dx + dy * dy);
          if (len > maxLen || len < 60) continue;
          out.push({ a: Math.atan2(dy, dx), len, px: p1x, py: p1y, qx: l2.h ? p2u : l2.c, qy: l2.h ? l2.c : p2u });
        }
      }
    }
  }

  // 线段可见性预判（忽略两端 skip 距离，用于反弹前的遮挡过滤）
  function segmentClear(wi, x1, y1, x2, y2, skip) {
    const dx = x2 - x1, dy = y2 - y1;
    const d = Math.hypot(dx, dy);
    if (d <= skip * 2 + 4) return true;
    const inner = d - skip * 2;
    const steps = Math.ceil(inner / 10);
    for (let i = 1; i < steps; i++) {
      const t = (skip + inner * i / steps) / d;
      if (findWallRect(wi, x1 + dx * t, y1 + dy * t, BULLET_R + 1)) return false;
    }
    return true;
  }

  // 安全区“有利地形”锚点：优先中央且开阔、可机动，并与最近敌人保持合理交战距离
  function chooseHome(wi, zone, cz, active, ts, enemy) {
    const cx = zone.x + zone.w / 2, cy = zone.y + zone.h / 2;
    const r = insetRect(zone, 28);
    if (r.w <= 0 || r.h <= 0) return { x: cx, y: cy };
    const cols = clamp(Math.round(r.w / 40), 2, 6), rows = clamp(Math.round(r.h / 40), 2, 4);
    let best = null, bestS = -Infinity;
    for (let j = 0; j <= rows; j++) for (let i = 0; i <= cols; i++) {
      const x = r.x + r.w * i / cols, y = r.y + r.h * j / rows;
      if (active && insideCZ(x, y, cz)) continue;
      if (findWallRect(wi, x, y, TANK_R + 6)) continue;
      const clr = clearanceAt(wi, x, y);
      if (clr < 34) continue;
      const dC = Math.hypot(x - cx, y - cy);
      const open = openDirCount(wi, x, y, ts || 135);
      let s = -dC * 0.9 + Math.min(34, clr) * 0.9 + open * 4;
      if (enemy) {
        const dE = Math.hypot(x - enemy.x, y - enemy.y);
        if (dE < 200) s -= (200 - dE) * 1.5;
        else if (dE > 360) s -= (dE - 360) * 0.12;
        if (dE < 420 && lineClearWalls(wi, x, y, enemy.x, enemy.y)) s -= 12;
      }
      if (s > bestS) { bestS = s; best = { x, y }; }
    }
    if (best) return best;
    return {
      x: clamp(cx, zone.x + 24, zone.x + zone.w - 24),
      y: clamp(cy, zone.y + 24, zone.y + zone.h - 24)
    };
  }

  // 提前量方位：用目标预测轨迹求最早可命中的视线方位（忽略遮挡，交由 trace 验证）
  function leadBearing(lead, tx, ty, mx, my, bs) {
    if (!lead) return Math.atan2(ty - my, tx - mx);
    let bx = tx, by = ty;
    for (let i = 0; i < lead.n; i++) {
      const t = (i + 1) * TICK_DT;
      if (t > 2.4) break;
      const px = lead.xs[i], py = lead.ys[i];
      const dx = px - mx, dy = py - my;
      const reach = bs * t + HIT_R;
      if (dx * dx + dy * dy <= reach * reach) { bx = px; by = py; break; }
    }
    return Math.atan2(by - my, bx - mx);
  }

  function escapeCount(wi, x, y, zone, speed) {
    let count = 0;
    for (let k = 0; k < 8; k++) {
      const a = k * Math.PI / 4, ux = Math.cos(a), uy = Math.sin(a);
      let ok = true;
      for (let j = 1; j <= 4; j++) {
        const t = j * 0.15;
        const px = x + ux * speed * t, py = y + uy * speed * t;
        if (!inArena(px, py, TANK_R + 2) || findWallRect(wi, px, py, TANK_R + 2)) { ok = false; break; }
      }
      if (ok) {
        const ex = x + ux * speed * 0.6, ey = y + uy * speed * 0.6;
        if (zoneMargin(ex, ey, zone) >= 0) count++;
      }
    }
    return count;
  }

  function findWaypoint(wi, me, gx, gy, opt) {
    const startCol = clamp(Math.floor(me.x / CELL), 0, COLS - 1);
    const startRow = clamp(Math.floor(me.y / CELL), 0, ROWS - 1);
    const goalCol = clamp(Math.floor(gx / CELL), 0, COLS - 1);
    const goalRow = clamp(Math.floor(gy / CELL), 0, ROWS - 1);
    const start = startRow * COLS + startCol, goal = goalRow * COLS + goalCol;
    if (start === goal) return { x: gx, y: gy };
    const N = COLS * ROWS;
    const dist = new Float64Array(N).fill(Infinity);
    const prev = new Int16Array(N).fill(-1);
    const done = new Uint8Array(N);
    dist[start] = 0;
    const zoneRect = opt.zoneRect || null;
    const allowCZ = !!opt.allowCZ;
    for (let iter = 0; iter < N; iter++) {
      let u = -1, best = Infinity;
      for (let i = 0; i < N; i++) if (!done[i] && dist[i] < best) { best = dist[i]; u = i; }
      if (u < 0) break;
      if (u === goal) break;
      done[u] = 1;
      const uc = u % COLS, ur = (u / COLS) | 0;
      const tryN = (v) => {
        if (v < 0 || done[v]) return;
        const vc = v % COLS, vr = (v / COLS) | 0;
        const cx = vc * CELL + CELL / 2, cy = vr * CELL + CELL / 2;
        let cost = 1;
        if (zoneRect) {
          const outside = cx < zoneRect.x || cx > zoneRect.x + zoneRect.w || cy < zoneRect.y || cy > zoneRect.y + zoneRect.h;
          if (outside) cost += opt.zonePenalty != null ? opt.zonePenalty : 40;
        }
        if (opt.avoidCZ && insideCZ(cx, cy, opt.cz)) cost += 18;
        const nd = dist[u] + cost;
        if (nd < dist[v]) { dist[v] = nd; prev[v] = u; }
      };
      if (uc > 0 && !wi.vBlock[uc][ur]) tryN(u - 1);
      if (uc < COLS - 1 && !wi.vBlock[uc + 1][ur]) tryN(u + 1);
      if (ur > 0 && !wi.hBlock[ur][uc]) tryN(u - COLS);
      if (ur < ROWS - 1 && !wi.hBlock[ur + 1][uc]) tryN(u + COLS);
    }
    if (prev[goal] < 0) return { x: gx, y: gy };
    const path = [];
    let cur = goal;
    while (cur !== -1 && cur !== start) { path.push(cur); cur = prev[cur]; }
    path.reverse();
    if (!path.length) return { x: gx, y: gy };
    let idx = 0;
    let wx = (path[0] % COLS) * CELL + CELL / 2, wy = ((path[0] / COLS) | 0) * CELL + CELL / 2;
    while (idx < path.length - 1 && Math.hypot(wx - me.x, wy - me.y) < 16) {
      idx++;
      wx = (path[idx] % COLS) * CELL + CELL / 2; wy = ((path[idx] / COLS) | 0) * CELL + CELL / 2;
    }
    if (Math.hypot(wx - me.x, wy - me.y) < 12 && idx === path.length - 1) return { x: gx, y: gy };
    return { x: wx, y: wy };
  }

  function chooseRefuge(sim, me, zone, enemy, activeCZ) {
    const r = insetRect(zone, 28);
    if (r.w <= 0 || r.h <= 0) return { x: clamp(me.x, zone.x, zone.x + zone.w), y: clamp(me.y, zone.y, zone.y + zone.h) };
    const cols = clamp(Math.round(r.w / 56), 2, 7), rows = clamp(Math.round(r.h / 48), 2, 5);
    let best = null, bestScore = -Infinity;
    for (let j = 0; j <= rows; j++) for (let i = 0; i <= cols; i++) {
      const x = r.x + (r.w * i) / cols, y = r.y + (r.h * j) / rows;
      if (activeCZ && insideCZ(x, y, sim.cz)) continue;
      if (findWallRect(sim.wallIdx, x, y, TANK_R + 4)) continue;
      const clr = clearanceAt(sim.wallIdx, x, y);
      if (clr < 24) continue;
      let s = 0;
      if (enemy) {
        const d = Math.hypot(x - enemy.x, y - enemy.y);
        s += Math.min(d, 300) * 0.8;
        if (!lineClearWalls(sim.wallIdx, x, y, enemy.x, enemy.y)) s += 140;
      }
      const dm = Math.hypot(x - me.x, y - me.y);
      if (dm > 300) s -= (dm - 300) * 0.4;
      s += Math.min(20, (clr - 24) * 0.5);
      if (s > bestScore) { bestScore = s; best = { x, y }; }
    }
    if (!best) return { x: clamp(me.x, zone.x + 20, zone.x + zone.w - 20), y: clamp(me.y, zone.y + 20, zone.y + zone.h - 20) };
    return best;
  }

  TA.registerController({
    id: 'deepseek',
    name: 'DeepSeek-V4.1-Flash',
    color: '#5b8cff',
    movementMode: 'free',
    create() {
      let wi = null, centerRects = null, centerZoneCache = null;
      let wallLines = null;
      let lastFireTime = -10, lastFireTick = -100;
      let lastMoveAngle = null;
      let lastProgressTime = 0, prevHpSig = null;
      let crossing = false, crossingGoal = null;
      let lastBankTick = -100, lastBlindTick = -100;
      let prevEnemyPos = new Map();
      let lastSeenTick = -1;
      let homeCacheKey = '', homeCache = null;

      function homeFor(zone, cz, active, ts, enemy) {
        const key = Math.round(zone.x / 16) + '|' + Math.round(zone.y / 16) + '|' +
          Math.round(zone.w / 16) + '|' + Math.round(zone.h / 16) + '|' + (active ? 1 : 0) +
          '|' + (enemy ? Math.round(enemy.x / 32) + ',' + Math.round(enemy.y / 32) : '-');
        if (key !== homeCacheKey) {
          homeCacheKey = key;
          homeCache = chooseHome(wi, zone, cz, active, ts, enemy);
        }
        return homeCache;
      }

      function ensureInit(state) {
        if (!wi) { wi = buildWallIndex(state.walls); wallLines = buildWallLines(wi); }
        if (!centerRects) {
          centerZoneCache = state.centerZone;
          centerRects = buildCenterRects(centerZoneCache);
        }
        if (centerZoneCache && (state.centerZone.x !== centerZoneCache.x || state.centerZone.y !== centerZoneCache.y ||
            state.centerZone.w !== centerZoneCache.w || state.centerZone.h !== centerZoneCache.h)) {
          centerZoneCache = state.centerZone;
          centerRects = buildCenterRects(centerZoneCache);
        }
      }

      function decide(state) {
        ensureInit(state);
        const me = state.self;
        const laserNow = (me.laserCharges || 0) > 0 && MAX_LASER > 0;
        const cfg = state.config || {};
        const TS = cfg.tankSpeed || CFG.tankSpeed;
        const BS = cfg.bulletSpeed || CFG.bulletSpeed;
        const BOUNCES = cfg.bulletBounces != null ? cfg.bulletBounces : CFG.bulletBounces;
        const LS = cfg.laserSpeed || CFG.laserSpeed || BS * 4;
        const MAX_AMMO = cfg.maxAmmo || CFG.maxAmmo;
        const z = state.safeZone;
        const cz = state.centerZone;
        const active = state.centerBarrierActive === true;
        const now = state.time;
        const tick = state.tick;
        const myInsideCZ = insideCZ(me.x, me.y, cz);
        const mySide = me.x < cz.x ? -1 : (me.x > cz.x + cz.w ? 1 : 0);
        const clearanceMe = clearanceAt(wi, me.x, me.y);
        const sim = {
          W: state.arena.width, H: state.arena.height, wallIdx: wi, centerRects,
          cz, active, bs: BS, bouncesInit: BOUNCES, lifetime: BULLET_LIFETIME,
          immuneTime: IMMUNE_TIME, tanks: state.tanks, meId: me.id, me
        };
        // 激光高速飞行（LS=4×弹速）：无存活时间上限，走完全部弹射后撞墙/边界/命中才消失。
        // 仿真时间视界按最坏路径 (弹射数+1) 段 × 场地对角线 / 激光速度 估算（仿真遇墙/命中会提前结束）。
        const LASER_MAX_T = ((BOUNCES + 1) * Math.hypot(sim.W, sim.H)) / LS + 0.2;

        // 进度记录（用于僵持判定）：仅以可观测的 HP 变化为进展
        let hpSig = 0;
        for (let i = 0; i < state.tanks.length; i++) hpSig += state.tanks[i].hp * 31 + (state.tanks[i].alive ? 7 : 0);
        if (prevHpSig === null) { prevHpSig = hpSig; lastProgressTime = now; }
        else if (hpSig !== prevHpSig) { prevHpSig = hpSig; lastProgressTime = now; }

        const enemies = [];
        for (let i = 0; i < state.tanks.length; i++) {
          const t = state.tanks[i];
          if (t.alive && t.id !== me.id) enemies.push(t);
        }
        // 目标速度估计（上一 tick 位置差分；异常跳变视为 0）
        if (tick < lastSeenTick) prevEnemyPos.clear();
        lastSeenTick = tick;
        const enemyVel = new Map();
        for (let i = 0; i < enemies.length; i++) {
          const e = enemies[i];
          const prev = prevEnemyPos.get(e.id);
          let vx = 0, vy = 0, turn = 0;
          if (prev && tick > prev.tick && tick - prev.tick <= 3) {
            const dt = (tick - prev.tick) * TICK_DT;
            vx = (e.x - prev.x) / dt; vy = (e.y - prev.y) / dt;
            if (vx * vx + vy * vy > TS * TS * 1.3) { vx = 0; vy = 0; }
            if (prev.vx !== undefined) {
              turn = Math.hypot(vx - prev.vx, vy - prev.vy) / dt;
            }
          }
          enemyVel.set(e.id, { vx, vy, turn });
          prevEnemyPos.set(e.id, { x: e.x, y: e.y, tick, vx, vy });
        }
        if (prevEnemyPos.size > 8) {
          for (const id of Array.from(prevEnemyPos.keys())) {
            if (!enemies.some(e => e.id === id)) prevEnemyPos.delete(id);
          }
        }
        const enemiesByDist = enemies.slice().sort((a, b) => {
          const da = Math.hypot(a.x - me.x, a.y - me.y), db = Math.hypot(b.x - me.x, b.y - me.y);
          return da - db;
        });
        const nearest = enemiesByDist[0] || null;
        const primary = enemies.slice().sort((a, b) => {
          if (a.hp !== b.hp) return a.hp - b.hp;
          const da = Math.hypot(a.x - me.x, a.y - me.y), db = Math.hypot(b.x - me.x, b.y - me.y);
          if (Math.abs(da - db) > 1e-6) return da - db;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })[0] || null;
        const enemyInsideCZ = enemies.some(e => insideCZ(e.x, e.y, cz));
        const anyEnemyOpposite = enemies.some(e => !insideCZ(e.x, e.y, cz) && mySide !== 0 && ((e.x < cz.x) ? -1 : 1) !== mySide);
        // 持有激光充能的敌人：下一次开火为瞬时激光，用于走位规避其直射线
        const laserEnemies = [];
        for (let i = 0; i < enemies.length; i++) {
          if ((enemies[i].laserCharges || 0) > 0) laserEnemies.push(enemies[i]);
        }

        // 子弹分析（所有子弹按最多 bulletLifetime=3.0 s 寿命仿真；保留前 0.8 s 轨迹用于机动评估）
        const bulletData = [];
        for (let i = 0; i < state.bullets.length; i++) {
          const b = state.bullets[i];
          const pts = [];
          let tti = Infinity;
          runBullet(
            sim, b.x, b.y, b.vx, b.vy, b.bouncesLeft, 0, BULLET_LIFETIME, false,
            (x, y, t) => {
              if (t <= 0.8 + 1e-9) pts.push(x, y);
              if (tti === Infinity) {
                const dx = x - me.x, dy = y - me.y;
                if (dx * dx + dy * dy <= HIT_R2) tti = t;
              }
            });
          bulletData.push({ id: b.id, ownerId: b.ownerId, pts, tti });
        }
        // 在飞激光光束同样作为威胁源（高速飞行 4×弹速、弹射规则同子弹；威胁评估只需 0.85 s 视界）
        if (state.lasers && state.lasers.length) {
          const simLaser = Object.assign({}, sim, { bs: LS, lifetime: Infinity });
          for (let i = 0; i < state.lasers.length; i++) {
            const l = state.lasers[i];
            if (!l || l.alive === false) continue;
            const pts = [];
            let tti = Infinity;
            runBullet(
              simLaser, l.x, l.y, l.vx, l.vy, l.bouncesLeft, 0, 0.85, false,
              (x, y, t) => {
                if (t <= 0.8 + 1e-9) pts.push(x, y);
                if (tti === Infinity) {
                  const dx = x - me.x, dy = y - me.y;
                  if (dx * dx + dy * dy <= HIT_R2) tti = t;
                }
              });
            bulletData.push({ id: l.id, ownerId: l.ownerId, pts, tti });
          }
        }
        let urgent = false;
        for (let i = 0; i < bulletData.length; i++) if (bulletData[i].tti <= 0.45) { urgent = true; break; }

        // 模式判定
        let mode = 'N';
        const dNear = nearest ? Math.hypot(nearest.x - me.x, nearest.y - me.y) : 9999;
        if (me.hp <= 1 || (me.ammo === 0 && !laserNow && dNear <= 480) ||
            (nearest && dNear <= 260 && escapeCount(wi, me.x, me.y, z, TS) <= 1) ||
            zoneMargin(me.x, me.y, z) < 0) {
          mode = 'S';
        } else {
          let cautious = (me.hp === 2) || (me.ammo === 1 && !laserNow) || (nearest !== null && dNear <= 170);
          if (!cautious && enemies.length >= 2) {
            for (let i = 0; i < enemies.length && !cautious; i++) {
              const ei = enemies[i];
              const di = Math.hypot(ei.x - me.x, ei.y - me.y);
              if (di > 320) continue;
              for (let j = i + 1; j < enemies.length; j++) {
                const ej = enemies[j];
                if (Math.hypot(ej.x - me.x, ej.y - me.y) > 320) continue;
                const ai = Math.atan2(ei.y - me.y, ei.x - me.x);
                const aj = Math.atan2(ej.y - me.y, ej.x - me.x);
                if (Math.abs(angleDiff(ai, aj)) >= 2.084) { cautious = true; break; }
              }
            }
          }
          if (cautious) mode = 'C';
        }

        // 阶段与下一安全区
        const stage = state.zoneStage || 1;
        const currentZ = z;
        let zoneFocus = null;
        const dz0 = zoneMargin(me.x, me.y, currentZ);
        const home = homeFor(currentZ, cz, active, TS, nearest);
        const dHomeNow = Math.hypot(me.x - home.x, me.y - home.y);
        // 毒外风险：被困死胡同/口袋，或继续停留的毒伤风险高于直接冲回
        let desperateReturn = false;
        if (dz0 < 0) {
          const openDirs = openDirCount(wi, me.x, me.y, TS);
          const travelT = (-dz0) / TS + 0.1;
          const riskDmg = Math.floor((travelT + 1.45) / 1.5); // 最坏情形：毒伤计时临近触发
          const trapped = openDirs <= 2;
          desperateReturn = trapped || riskDmg >= me.hp || (me.hp <= 2 && (-dz0 > 50 || dNear <= 320));
        }
        if (dz0 < 0) {
          const inset = insetRect(currentZ, 22);
          zoneFocus = {
            kind: 'return', rect: inset, goal: home,
            weight: desperateReturn ? 230 : 120
          };
        } else if (state.zonePhase === 'wait' && stage >= 1 && stage <= ZONES.length && typeof state.nextShrinkIn === 'number') {
          const nextRect = rectFromGrid(ZONES[stage - 1].grid);
          const inset = insetRect(nextRect, 20);
          const dNext = distToRect(me.x, me.y, inset);
          if (dNext > 1) {
            const tNeed = dNext / TS;
            if (state.nextShrinkIn <= tNeed + 2.5) {
              const nextHome = homeFor(nextRect, cz, false, TS, nearest);
              zoneFocus = { kind: 'pre', rect: inset, goal: nextHome, weight: 105 };
            }
          }
        }

        // 过障/僵持状态机
        if (crossing) {
          if (me.hp <= 1 && !myInsideCZ) crossing = false;
          else if (enemyInsideCZ) crossing = false;
          else if (mySide === 0) { /* still inside strip */ }
          else if (nearest && nearest.x < cz.x ? (mySide === -1) : (mySide === 1)) crossing = false;
        }
        if (!crossing && active && !myInsideCZ && mySide !== 0 && nearest && !enemyInsideCZ &&
            anyEnemyOpposite && me.hp >= 2) {
          const sameSideEnemy = enemies.some(e => (e.x < cz.x ? -1 : (e.x > cz.x + cz.w ? 1 : 0)) === mySide);
          if (!sameSideEnemy) {
            const distSep = dNear;
            const stall = now - lastProgressTime;
            let want = false;
            if (nearest.ammo === 0 && distSep >= 240) want = true;
            else if (stall > 12 && me.hp >= nearest.hp) want = true;
            if (want) {
              crossing = true;
              const es = nearest.x < cz.x ? -1 : 1;
              const gxSide = es < 0 ? Math.max(currentZ.x + 26, cz.x - 46) : Math.min(currentZ.x + currentZ.w - 26, cz.x + cz.w + 46);
              let gy = nearest.y > currentZ.y + currentZ.h / 2 ? currentZ.y + 32 : currentZ.y + currentZ.h - 32;
              gy = clamp(gy, currentZ.y + 26, currentZ.y + currentZ.h - 26);
              crossingGoal = { x: gxSide, y: gy };
            }
          }
        }
        if (crossing) {
          if (!crossingGoal) crossing = false;
          else {
            const es = nearest && nearest.x < cz.x ? -1 : 1;
            if (es < 0) crossingGoal.x = Math.max(currentZ.x + 26, Math.min(cz.x - 30, crossingGoal.x));
            else crossingGoal.x = Math.min(currentZ.x + currentZ.w - 26, Math.max(cz.x + cz.w + 30, crossingGoal.x));
            crossingGoal.y = clamp(crossingGoal.y, currentZ.y + 26, currentZ.y + currentZ.h - 26);
          }
        }

        // 激光拾取物：高速飞行光束、不耗普通弹药的免费 1 点伤害，抢到还能阻止敌方获得；
        // 除保命/回圈硬约束外积极拾取；v3.6：拾取物被毒区覆盖后不再消失，允许在圈内出发“浅尝毒区”快取（暴露时间有界）
        let pickupGoal = null;
        let pickupPoison = false;
        const preFocus = zoneFocus !== null && zoneFocus.kind === 'pre';
        // 不再因 !urgent 放弃拾取：urgent 时方向选择本身已被限制在 minD≥25 的安全候选内，导航仍可引导安全地靠近
        // 预占位（pre）状态下若抢完仍来得及进下一圈，也允许顺路抢激光
        // 已踏出安全区（回圈途中）时仍可续取近处毒区拾取物：非紧急回圈、hp≥2、非 S 态
        const poisonMid = zoneFocus !== null && zoneFocus.kind === 'return' && !desperateReturn && me.hp >= 2 && mode !== 'S';
        if (!laserNow && (me.laserCharges || 0) < MAX_LASER && state.pickups && state.pickups.length &&
            (!zoneFocus || preFocus || poisonMid) && (dz0 >= 0 || poisonMid)) {
          const trappedS = nearest !== null && dNear <= 260 && escapeCount(wi, me.x, me.y, z, TS) <= 1;
          let bestP = null, bestD = Infinity;
          for (let pi = 0; pi < state.pickups.length; pi++) {
            const p = state.pickups[pi];
            const dp = Math.hypot(p.x - me.x, p.y - me.y);
            if (dp <= PICKUP_REACH + 1 || dp > 760) continue;
            // 到达时（含 0.25 s 裕量）拾取物仍在安全区内缩 15 px 以内：按常规圈内拾取
            const tReach = dp / TS + 0.12;
            const zAt = zoneRectAt(now + tReach + 0.25);
            const insideAtArrival = !(p.x < zAt.x + PICKUP_RADIUS || p.x > zAt.x + zAt.w - PICKUP_RADIUS ||
                p.y < zAt.y + PICKUP_RADIUS || p.y > zAt.y + zAt.h - PICKUP_RADIUS);
            let poisonPick = false;
            if (!insideAtArrival) {
              // 毒区覆盖/到达时已在毒区的拾取物：只在「当前在圈内出发、非 pre 预占位、hp≥2、非 S 态、最近敌不近、
              // 往返毒区暴露时间 ≤ 约 1.1 s（最多挨 1 次毒伤，from 1.5 s 扣血间隔）」时做浅尝快取；否则放弃
              if (preFocus || me.hp < 2 || mode === 'S' || trappedS) continue;
              const dOutNow = -zoneMargin(p.x, p.y, currentZ);
              const dOutAt = -zoneMargin(p.x, p.y, zAt);
              const dOut = Math.max(dOutNow, dOutAt);
              if (dOut <= 0) continue;
              if (dz0 >= 0) {
                // 圈内出发：往返暴露 ≤ 约 1.1 s（2×dOut/TS + 0.3 ≤ 1.25），最多挨 1 次毒伤
                if (2 * dOut / TS + 0.3 > 1.25) continue;
              } else {
                // 已在毒区（poisonMid）：剩余暴露（到拾取物 + 回圈边）≤ 1.0 s，最多再挨 1 次毒伤
                if (dp / TS + dOut / TS + 0.2 > 1.0) continue;
              }
              if (dNear <= 260) continue;
              if (nearest && Math.hypot(p.x - nearest.x, p.y - nearest.y) < 300) continue;
              poisonPick = true;
            } else if (preFocus) {
              const ns = state.nextShrinkIn;
              const tBack = distToRect(p.x, p.y, zoneFocus.rect) / TS;
              if (typeof ns !== 'number' || tReach + 0.1 + tBack > ns - 0.35) continue;
            }
            if (nearest) {
              const de = Math.hypot(p.x - nearest.x, p.y - nearest.y);
              // 竞速判定：仅当敌方明显更近（>30 px）才放弃，其余情况均争取
              if (de + 30 < dp) continue;
            }
            if (mode === 'S') {
              if (trappedS) continue; // 被钉在死角优先脱困
              if (me.hp <= 1) {
                // 残血：只接极近且明显远离敌人的顺路拾取，不绕远不冒险
                if (dp > 150 || dNear <= 220) continue;
                if (nearest && Math.hypot(p.x - nearest.x, p.y - nearest.y) < 240) continue;
              } // 其余 S 态（hp≥2 且未被钉死角）也允许抢激光
            }
            if (dp < bestD) { bestD = dp; bestP = p; pickupPoison = poisonPick; }
          }
          if (bestP) { pickupGoal = bestP; if (zoneFocus) zoneFocus = null; }
        }

        // 机动目标（导航 + 权重）
        let nav = null;
        if (active && myInsideCZ && !crossing) {
          // 立即出框：选最近且在圈内/安全的出口点
          const cands = [];
          const ym = clamp(me.y, currentZ.y + 24, currentZ.y + currentZ.h - 24);
          const xm = clamp(me.x, currentZ.x + 24, currentZ.x + currentZ.w - 24);
          const pushPt = (x, y) => {
            if (insideCZ(x, y, cz)) return;
            const mg = zoneMargin(x, y, currentZ);
            if (mg < 8) return;
            if (findWallRect(wi, x, y, TANK_R + 4)) return;
            const d = Math.hypot(x - me.x, y - me.y);
            const ed = nearest ? Math.hypot(x - nearest.x, y - nearest.y) : 300;
            cands.push({ x, y, score: d - Math.min(ed, 400) * 0.2 });
          };
          pushPt(cz.x - 26, ym); pushPt(cz.x + cz.w + 26, ym);
          pushPt(xm, cz.y - 26); pushPt(xm, cz.y + cz.h + 26);
          let best = null, bestS = Infinity;
          for (const c of cands) if (c.score < bestS) { bestS = c.score; best = c; }
          const exitGoal = best || { x: cz.x - 26, y: me.y };
          const wp = findWaypoint(wi, me, exitGoal.x, exitGoal.y,
            { zoneRect: currentZ, zonePenalty: 60, avoidCZ: false, allowCZ: true, cz });
          nav = { x: wp.x, y: wp.y, weight: 150, kind: 'exit' };
        } else if (zoneFocus) {
          const wp = findWaypoint(wi, me, zoneFocus.goal.x, zoneFocus.goal.y,
            { zoneRect: currentZ, zonePenalty: zoneFocus.kind === 'return' ? 80 : 25, avoidCZ: active && !crossing, allowCZ: crossing, cz });
          nav = { x: wp.x, y: wp.y, weight: zoneFocus.weight, kind: zoneFocus.kind === 'return' ? 'return' : 'pre' };
        } else if (crossing && crossingGoal) {
          const wp = findWaypoint(wi, me, crossingGoal.x, crossingGoal.y,
            { zoneRect: currentZ, zonePenalty: 45, avoidCZ: false, allowCZ: true, cz });
          nav = { x: wp.x, y: wp.y, weight: 135, kind: 'cross' };
        } else if (pickupGoal) {
          const wp = findWaypoint(wi, me, pickupGoal.x, pickupGoal.y,
            { zoneRect: currentZ, zonePenalty: 25, avoidCZ: active, allowCZ: false, cz });
          nav = { x: wp.x, y: wp.y, weight: 140, kind: 'pickup', poison: pickupPoison };
        } else if (mode === 'S' && nearest) {
          const refuge = chooseRefuge(
            { wallIdx: wi, cz, active }, me, currentZ, nearest, active);
          const wp = findWaypoint(wi, me, refuge.x, refuge.y,
            { zoneRect: currentZ, zonePenalty: 40, avoidCZ: active, allowCZ: false, cz });
          nav = { x: wp.x, y: wp.y, weight: 65, kind: 'refuge' };
        } else if (nearest && !enemyInsideCZ) {
          const sep = active && mySide !== 0 && (nearest.x < cz.x ? -1 : (nearest.x > cz.x + cz.w ? 1 : 0)) !== 0 &&
                      ((nearest.x < cz.x ? -1 : 1) !== mySide);
          if (!sep && !lineClearWalls(wi, me.x, me.y, nearest.x, nearest.y)) {
            const wp = findWaypoint(wi, me, nearest.x, nearest.y,
              { zoneRect: currentZ, zonePenalty: 30, avoidCZ: active, allowCZ: false, cz });
            nav = { x: wp.x, y: wp.y, weight: 55, kind: 'flank' };
          }
        }

        // 候选移动方向评分（32 方向 + 条件允许的停止）
        const poisonNav = !!(nav && nav.kind === 'pickup' && nav.poison);
        const ANGLES = 32, STEP_A = TAU / ANGLES;
        const looks = [0.15, 0.30, 0.45, 0.60];
        const candScores = new Float64Array(ANGLES);
        const candMinD = new Float64Array(ANGLES);
        const candValid = new Uint8Array(ANGLES);
        let bestScore = -Infinity, bestAngle = null, bestMinD = -1, bestIdx = -1;

        // 规则阶段表预测 10 s 后的安全区：用于提前离开将被收缩裁掉的边带/口袋，并避免在其内停驻
        const futureZ = zoneRectAt(now + 10);
        const evalDir = (angle, isStop) => {
          const ux = isStop ? 0 : Math.cos(angle), uy = isStop ? 0 : Math.sin(angle);
          const vx = ux * TS, vy = uy * TS;
          // 临近导航航点时按剩余距离收短评估视界，避免 0.6s 评估步长越过航点撞墙/贴墙而卡滞
          const wpD = nav ? Math.hypot(nav.x - me.x, nav.y - me.y) : Infinity;
          const evalT = wpD < TS * 0.6 ? Math.max(0.12, wpD / TS) : 0.6;
          if (!isStop) {
            for (let li = 0; li < looks.length; li++) {
              const t = Math.min(looks[li], evalT);
              const px = me.x + vx * t, py = me.y + vy * t;
              if (!inArena(px, py, TANK_R + 2) || findWallRect(wi, px, py, TANK_R + 2)) return { valid: false };
            }
          }
          const endX = me.x + vx * evalT, endY = me.y + vy * evalT;
          if (!inArena(endX, endY, TANK_R + 2)) return { valid: false };

          // 子弹最小间距（0.7 s 内，所有子弹）
          let minD2 = Infinity;
          for (let bi = 0; bi < bulletData.length; bi++) {
            const pts = bulletData[bi].pts;
            const np = pts.length >> 1;
            for (let p = 0; p < np; p++) {
              const t = (p + 1) * SUB_DT;
              if (t > 0.7 + 1e-9) break;
              // 引擎每 tick 先整体移动再推进子弹：按 tick 取离散位移后的自车位置
              const kk = Math.max(1, Math.min(36, Math.ceil(t / TICK_DT - 1e-9)));
              const st = Math.min(0.6, kk * TICK_DT);
              const sx = me.x + vx * st, sy = me.y + vy * st;
              const dx = pts[p * 2] - sx, dy = pts[p * 2 + 1] - sy;
              const d2 = dx * dx + dy * dy;
              if (d2 < minD2) minD2 = d2;
            }
          }
          const minD = minD2 === Infinity ? 999 : Math.sqrt(minD2);

          let s = 0;
          const dzEnd = zoneMargin(endX, endY, currentZ);
          if (zoneFocus) {
            const dEnd = distToRect(endX, endY, zoneFocus.rect);
            const dNow = distToRect(me.x, me.y, zoneFocus.rect);
            if (dNow <= 1) s += 30;
            else s += (desperateReturn ? 190 : 120) * clamp((dNow - dEnd) / (TS * 0.6), -1, 1);
            if (dEnd <= 1) s += 30;
            if (dzEnd < 0) s -= (desperateReturn ? 10 : 40);
            if (desperateReturn) s += 70 * clamp((dzEnd - dz0) / 24, -1, 1);
          } else {
            // 毒区快取途中：仅对离开安全区小幅减分（导航权重主导），其余场景维持重罚不出圈
            if (dzEnd < 0) s -= poisonNav ? 22 : 170;
            else s += 25 * clamp((dzEnd - 22) / 40, -1, 1);
            // 安全区中央及周围有利地形占位（靠近 home 锚点，形成地形控制）；拾取途中降低锚点牵引
            const dHomeEnd = Math.hypot(endX - home.x, endY - home.y);
            const homeW = (nav && nav.kind === 'pickup') ? 0.4 : 1;
            s += 36 * homeW * clamp((dHomeNow - dHomeEnd) / (TS * 0.6), -1, 1);
            if (dHomeEnd > 150) s -= Math.min(30, (dHomeEnd - 150) * 0.12) * homeW;
            // 未来安全区余量：终点落在 10 s 后圈外重罚，贴近未来圈边也扣分（毒区快取途中不因贴近/越过未来圈边再加罚）
            if (!poisonNav) {
              const fmEnd = zoneMargin(endX, endY, futureZ);
              if (fmEnd < 0) s -= 55;
              else if (fmEnd < 22) s -= (22 - fmEnd) * 2.5;
            }
          }
          if (nav) {
            const na = Math.atan2(nav.y - me.y, nav.x - me.x);
            s += nav.weight * Math.cos(angleDiff(angle, na));
          }
          if (nearest) {
            const dNowN = dNear, dEndN = Math.hypot(endX - nearest.x, endY - nearest.y);
            if (dNowN < 180) s += 40 * clamp((dEndN - dNowN) / 60, -1, 1);
            else if (dNowN > 320) s += 40 * clamp((dNowN - dEndN) / 60, -1, 1);
            // 近距防贴脸：敌方有弹/激光充能且直线可见时，避免把车送到其贴脸必中距离（<92 px 强罚，92~110 轻微）；无弹时仍避免 <45 px 贴身
            if (dEndN < 92) {
              const hardThreat = (nearest.ammo || 0) > 0 || (nearest.laserCharges || 0) > 0;
              if (lineClearWalls(wi, endX, endY, nearest.x, nearest.y)) {
                if (hardThreat) s -= 46 + (92 - dEndN) * 2.4;
                else s -= 20 + (92 - dEndN) * 0.9;
              } else if (dEndN < 45) s -= (45 - dEndN) * 1.0;
            }
            const theta = Math.atan2(nearest.y - me.y, nearest.x - me.x);
            const sepNow = active && mySide !== 0 && !insideCZ(nearest.x, nearest.y, cz) &&
              ((nearest.x < cz.x) ? -1 : (nearest.x > cz.x + cz.w ? 1 : 0)) !== mySide;
            if (!sepNow && !desperateReturn && dNowN <= 360) s += 14 * Math.abs(Math.sin(angleDiff(angle, theta)));
          }
          if (active) {
            if (insideCZ(endX, endY, cz)) s += crossing ? -8 : -110;
            else {
              if (enemyInsideCZ) s += 35;
              const sepNow = mySide !== 0 && anyEnemyOpposite;
              if (sepNow) s += 6;
            }
          }
          // 敌方持有激光充能：其光束高速但仍需飞行时间，避免停留/走入其直射线（权重较瞬时版下调，实际在飞光束按威胁源规避）
          if (laserEnemies.length && !desperateReturn) {
            const lr2 = LS * LASER_MAX_T;
            for (let ei = 0; ei < laserEnemies.length; ei++) {
              const le = laserEnemies[ei];
              const dEnd2 = (endX - le.x) * (endX - le.x) + (endY - le.y) * (endY - le.y);
              const dNow2 = (me.x - le.x) * (me.x - le.x) + (me.y - le.y) * (me.y - le.y);
              const losEnd = dEnd2 <= lr2 * lr2 && lineClearWalls(wi, le.x, le.y, endX, endY);
              if (losEnd) s -= 36;
              else if (dNow2 <= lr2 * lr2 && lineClearWalls(wi, le.x, le.y, me.x, me.y)) s += 18;
            }
          }
          const clrEnd = clearanceAt(wi, endX, endY);
          if (clrEnd < 30) s -= (30 - clrEnd) * 2.2;
          else s += Math.min(12, (clrEnd - 30) * 0.35);
          const esc = escapeCount(wi, endX, endY, currentZ, TS);
          if (desperateReturn) {
            // 抗毒回圈优先：不再因“圈外/死胡同”惩罚正确朝安全区移动的方向
            if (esc <= 0) s -= 8;
            else if (esc === 1) s -= 3;
            else s += Math.min(8, (esc - 2) * 3);
          } else if (esc <= 0) s -= 120;
          else if (esc === 1) s -= 85;
          else if (esc === 2) s -= 18;
          else s += Math.min(10, (esc - 2) * 3);
          if (!isStop && lastMoveAngle !== null) s += 12 * Math.cos(angleDiff(angle, lastMoveAngle));
          if (isStop && lastMoveAngle === null) s += 8;

          if (minD <= 19) s -= 600;
          else if (minD < 25) s = s - 300 + (minD - 25) * 30;
          else if (minD < 40) s += -300 + (minD - 25) * 30;
          else s += 150;
          return { valid: true, score: s, minD, endX, endY };
        };

        const results = [];
        for (let k = 0; k < ANGLES; k++) {
          const a = k * STEP_A;
          const r = evalDir(a, false);
          if (r.valid) {
            results.push({ angle: a, score: r.score, minD: r.minD, valid: true });
            candScores[k] = r.score; candMinD[k] = r.minD; candValid[k] = 1;
          } else {
            results.push({ angle: a, score: -Infinity, minD: 0, valid: false });
            candScores[k] = -Infinity; candMinD[k] = 0; candValid[k] = 0;
          }
        }

        // 停止候选（仅满足全部停止条件时参与；规避/回圈/预占位/过障/出框时不允许）
        let stopRes = null;
        const nearStopThreat = nearest !== null && dNear < 110 &&
          ((nearest.ammo || 0) > 0 || (nearest.laserCharges || 0) > 0) &&
          lineClearWalls(wi, me.x, me.y, nearest.x, nearest.y);
        const stopAllowed = !urgent && !zoneFocus && !nav && !crossing && !(active && myInsideCZ) &&
          !desperateReturn && dz0 >= 22 && clearanceMe >= 30 && nearest !== null &&
          zoneMargin(me.x, me.y, futureZ) >= 20 && !nearStopThreat;
        if (stopAllowed) {
          const r = evalDir(0, true);
          if (r.valid && r.minD > 40) {
            stopRes = { angle: null, score: r.score, minD: r.minD, valid: true };
          }
        }

        // 选择方向
        if (urgent) {
          let anySafe = false;
          for (let k = 0; k < ANGLES; k++) if (candValid[k] && candMinD[k] >= 25) { anySafe = true; break; }
          if (anySafe) {
            bestScore = -Infinity; bestIdx = -1;
            for (let k = 0; k < ANGLES; k++) {
              if (candValid[k] && candMinD[k] >= 25 && candScores[k] > bestScore) {
                bestScore = candScores[k]; bestIdx = k;
              }
            }
            bestAngle = bestIdx >= 0 ? bestIdx * STEP_A : null;
          } else {
            bestMinD = -1; bestScore = -Infinity; bestIdx = -1;
            for (let k = 0; k < ANGLES; k++) {
              if (!candValid[k]) continue;
              if (candMinD[k] > bestMinD || (candMinD[k] === bestMinD && candScores[k] > bestScore)) {
                bestMinD = candMinD[k]; bestScore = candScores[k]; bestIdx = k;
              }
            }
            bestAngle = bestIdx >= 0 ? bestIdx * STEP_A : null;
          }
        } else {
          let bestAny = -Infinity, bestK = -1;
          for (let k = 0; k < ANGLES; k++) {
            if (candValid[k] && candScores[k] > bestAny) { bestAny = candScores[k]; bestK = k; }
          }
          if (stopRes && (bestK < 0 || stopRes.score > bestAny)) {
            bestAngle = null;
          } else if (bestK >= 0) {
            let pick = bestK;
            if (lastMoveAngle !== null) {
              const lk = ((Math.round(lastMoveAngle / STEP_A) % ANGLES) + ANGLES) % ANGLES;
              if (candValid[lk] && bestAny - candScores[lk] < 8) pick = lk;
            }
            bestAngle = pick * STEP_A;
          } else {
            bestAngle = null;
          }
        }
        const moveAngle = bestAngle;
        lastMoveAngle = moveAngle;

        // 计划移动后的车体位置（引擎同 tick 先移动、后开火与推进子弹）
        const mvx = moveAngle === null ? 0 : Math.cos(moveAngle) * TS;
        const mvy = moveAngle === null ? 0 : Math.sin(moveAngle) * TS;
        const shotMe = { id: me.id, x: me.x + mvx * TICK_DT, y: me.y + mvy * TICK_DT };
        const shotInsideCZ = insideCZ(shotMe.x, shotMe.y, cz);
        const shotClearance = clearanceAt(wi, shotMe.x, shotMe.y);
        const selfAt = (t) => {
          const k = Math.max(1, Math.min(36, Math.ceil(t / TICK_DT - 1e-9)));
          const st = Math.min(0.6, k * TICK_DT);
          return [me.x + mvx * st, me.y + mvy * st];
        };

        // 射击决策
        let aim = primary ? Math.atan2(primary.y - me.y, primary.x - me.x) : (moveAngle === null ? me.angle : moveAngle);
        let fire = false;

        // 激光判定：持有充能时下一次开火为瞬时激光；本 tick 移动将拾取充能时同理（引擎先拾取后开火）
        let pickupNow = false;
        if (state.pickups && state.pickups.length) {
          for (let pi = 0; pi < state.pickups.length; pi++) {
            const p = state.pickups[pi];
            const dx = shotMe.x - p.x, dy = shotMe.y - p.y;
            if (dx * dx + dy * dy <= (PICKUP_REACH - 1e-6) * (PICKUP_REACH - 1e-6)) { pickupNow = true; break; }
          }
        }
        const laserShot = (laserNow || (pickupNow && MAX_LASER > 0));
        const hasKillTarget = enemies.some(e => e.hp === 1);
        const canShoot = (laserShot || me.ammo > 0) && enemies.length > 0 &&
          (laserShot || me.ammo > 1 || hasKillTarget) && (now - lastFireTime >= FIRE_COOLDOWN + 0.02 - 1e-9);
        if (canShoot) {
          // 门控：贴墙、屏障内、己方弹危险、同帧同灭守卫
          let gate = true;
          if (active && shotInsideCZ && !enemyInsideCZ) gate = false;
          if (!laserShot && mode === 'S' && me.ammo <= 1 && !hasKillTarget) gate = false;

          // 己方在飞弹：0.8 s 内进入计划轨迹 25 px 内 → 停火
          let ownDanger = false;
          for (let bi = 0; bi < bulletData.length && !ownDanger; bi++) {
            if (bulletData[bi].ownerId !== me.id) continue;
            const pts = bulletData[bi].pts;
            const np = pts.length >> 1;
            for (let p = 0; p < np; p++) {
              const t = (p + 1) * SUB_DT;
              if (t > 0.8 + 1e-9) break;
              const sp = selfAt(t);
              const dx = pts[p * 2] - sp[0], dy = pts[p * 2 + 1] - sp[1];
              if (dx * dx + dy * dy <= 25 * 25) { ownDanger = true; break; }
            }
          }
          if (ownDanger) gate = false;

          // hp==1：检查本 tick 内敌方子弹是否会在新位置命中；并确认计划位置在圈内
          const postX = me.x + mvx * TICK_DT, postY = me.y + mvy * TICK_DT;
          if (me.hp === 1) {
            if (zoneMargin(postX, postY, z) < 0) gate = false;
            if (gate) {
              let lethal = false;
              for (let bi = 0; bi < bulletData.length && !lethal; bi++) {
                if (bulletData[bi].ownerId === me.id) continue;
                const pts = bulletData[bi].pts;
                const np = pts.length >> 1;
                for (let p = 0; p < 2 && p < np; p++) {
                  const dx = pts[p * 2] - postX, dy = pts[p * 2 + 1] - postY;
                  if (dx * dx + dy * dy <= HIT_R2) { lethal = true; break; }
                }
              }
              if (lethal) gate = false;
            }
          }

          if (gate) {
            const simShot = {
              W: sim.W, H: sim.H, wallIdx: wi, centerRects, cz, active, bs: laserShot ? LS : BS,
              bouncesInit: BOUNCES, lifetime: laserShot ? Infinity : BULLET_LIFETIME, immuneTime: IMMUNE_TIME,
              meId: me.id, me: shotMe,
              tanks: state.tanks.map(t => t.id === me.id
                ? { id: t.id, x: shotMe.x, y: shotMe.y, alive: true }
                : t)
            };
            const rankMap = new Map();
            const ordered = enemies.slice().sort((a, b) => {
              if (a.hp !== b.hp) return a.hp - b.hp;
              const da = Math.hypot(a.x - me.x, a.y - me.y), db = Math.hypot(b.x - me.x, b.y - me.y);
              if (Math.abs(da - db) > 1e-6) return da - db;
              return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            });
            for (let i = 0; i < ordered.length; i++) rankMap.set(ordered[i].id, i);

            // 目标运动预测：对前 3 个目标按上一 tick 速度构建提前量轨迹（激光有飞行时间，与子弹同样需要提前量）
            const leadById = new Map();
            for (let ti = 0; ti < ordered.length && ti < 3; ti++) {
              const tk = ordered[ti];
              const v = enemyVel.get(tk.id);
              if (v && (v.vx * v.vx + v.vy * v.vy) > 400) {
                leadById.set(tk.id, buildLeadPath(wi, tk, v.vx, v.vy, LEAD_TICKS));
              }
            }
            if (leadById.size) {
              simShot.tanks = state.tanks.map(t => {
                if (t.id === me.id) return { id: t.id, x: shotMe.x, y: shotMe.y, alive: true };
                const ld = leadById.get(t.id);
                return ld ? { id: t.id, x: t.x, y: t.y, hp: t.hp, alive: t.alive, lead: ld } : t;
              });
            }

            // 己方在飞弹的近期必中伤害：已锁定击杀的目标不再重复开火
            const incomingDmg = new Map();
            for (let bi = 0; bi < state.bullets.length; bi++) {
              const b0 = state.bullets[bi];
              if (b0.ownerId !== me.id) continue;
              const h0 = runBullet(simShot, b0.x, b0.y, b0.vx, b0.vy, b0.bouncesLeft, 0, 1.1, true, null);
              if (h0 && h0.hitId !== me.id) incomingDmg.set(h0.hitId, (incomingDmg.get(h0.hitId) || 0) + 1);
            }
            if (state.lasers && state.lasers.length) {
              for (let li = 0; li < state.lasers.length; li++) {
                const l0 = state.lasers[li];
                if (!l0 || l0.ownerId !== me.id) continue;
                const h0 = runBullet(simShot, l0.x, l0.y, l0.vx, l0.vy, l0.bouncesLeft, 0, 0.8, true, null);
                if (h0 && h0.hitId !== me.id) incomingDmg.set(h0.hitId, (incomingDmg.get(h0.hitId) || 0) + 1);
              }
            }

            const pinnedCache = new Map();
            const targetPinned = (tk) => {
              if (pinnedCache.has(tk.id)) return pinnedCache.get(tk.id);
              const esc = escapeCount(wi, tk.x, tk.y, z, TS);
              const val = esc <= 1 || clearanceAt(wi, tk.x, tk.y) < 20;
              pinnedCache.set(tk.id, val);
              return val;
            };
            const consider = (cand) => {
              const tk = cand.tank;
              if (cand.hit.hitId === me.id || !tk || !tk.alive) return null;
              const limit = (tk.hp === 1 || targetPinned(tk)) ? 2.5 : 2.0;
              if (cand.hit.t > limit + 1e-9) return null;
              const b = cand.hit.bouncesUsed;
              if (b > 1 && !(tk.hp === 1 && b <= 2)) return null;
              if (!laserShot && me.ammo === 1 && tk.hp > 1) return null;
              if (active && shotInsideCZ) {
                if (!insideCZ(tk.x, tk.y, cz) || (!laserShot && cand.hit.t > 0.8 + 1e-9)) return null;
              }
              if (shotClearance < 30 && b > 0) return null;
              if (shotClearance < 20 && tk.hp > 1) return null;
              if ((incomingDmg.get(tk.id) || 0) >= tk.hp) return null;
              // 运动目标射击置信度（激光与子弹同用：二者都有飞行时间，命中依赖提前量预测）
              {
                const ev = enemyVel.get(tk.id);
                if (ev && !(tk.hp === 1 || targetPinned(tk))) {
                  const sp2 = ev.vx * ev.vx + ev.vy * ev.vy;
                  if (sp2 > 900) {
                    if (cand.hit.t > 1.2) return null;
                    if (ev.turn > 45 && cand.hit.t > 0.62) return null;
                  }
                }
              }
              return {
                angle: cand.angle, t: cand.hit.t, bounces: b, absOffset: cand.absOffset,
                rank: rankMap.has(tk.id) ? rankMap.get(tk.id) : 99,
                isKill: tk.hp === 1, targetId: tk.id, tank: tk
              };
            };
            const betterCand = (a, b) => {
              if (!b) return true;
              if (a.isKill !== b.isKill) return a.isKill;
              if (Math.abs(a.t - b.t) > 1e-9) return a.t < b.t;
              if ((a.width || 0) !== (b.width || 0)) return (a.width || 0) > (b.width || 0);
              if (a.bounces !== b.bounces) return a.bounces < b.bounces;
              if (Math.abs(a.absOffset - b.absOffset) > 1e-6) return a.absOffset < b.absOffset;
              if (a.rank !== b.rank) return a.rank < b.rank;
              return a.angle < b.angle;
            };
            const safeBySelf = (a) => {
              const sx = shotMe.x + Math.cos(a) * MUZZLE, sy = shotMe.y + Math.sin(a) * MUZZLE;
              let unsafe = false;
              // 激光有飞行时间（LS=4×弹速，无存活时间上限）：整条折线按时间逐点与自车计划位置 selfAt(t) 比对，防止弹回自伤/追尾自伤；普通子弹按 1.2 s 轨迹比对
              const selfTraceT = laserShot ? LASER_MAX_T : 1.2;
              const shotSpeed = laserShot ? LS : BS;
              runBullet(simShot, sx, sy, Math.cos(a) * shotSpeed, Math.sin(a) * shotSpeed, BOUNCES, 0, selfTraceT, false, (x, y, t) => {
                const sp = selfAt(t);
                const px = sp[0], py = sp[1];
                const dx = x - px, dy = y - py;
                if (dx * dx + dy * dy <= 25 * 25) { unsafe = true; return false; }
                return true;
              });
              return !unsafe;
            };
            const pickFromList = (list) => {
              list.sort((a, b) => (betterCand(a, b) ? -1 : (betterCand(b, a) ? 1 : 0)));
              for (let i = 0; i < list.length && i < 24; i++) {
                if (safeBySelf(list[i].angle)) return list[i];
              }
              return null;
            };

            let accepted = null;
            // 直接扫描：以目标提前量方位为中心 ±0.45 rad（静止目标等价于当前方位）
            const direct = [];
            for (let ti = 0; ti < ordered.length && ti < 3; ti++) {
              const tk = ordered[ti];
              const tx = tk.x, ty = tk.y;
              const bearing = leadBearing(leadById.get(tk.id) || null, tx, ty, shotMe.x, shotMe.y, BS);
              const drift = Math.hypot(tx - shotMe.x, ty - shotMe.y);
              const stepA = Math.min(0.03, Math.atan((0.7 * HIT_R) / Math.max(80, drift)));
              const nSteps = Math.ceil(0.45 / stepA);
              for (let j = -nSteps; j <= nSteps; j++) {
                const a = bearing + j * stepA;
                const hit = traceShotAngle(simShot, a, laserShot ? LASER_MAX_T : 2.5);
                if (!hit) continue;
                const tkHit = state.tanks.find(t => t.id === hit.hitId);
                const c = consider({ angle: a, hit, absOffset: Math.abs(j * stepA), tank: tkHit });
                if (c) direct.push(c);
              }
            }
            accepted = direct.length ? pickFromList(direct) : null;

            // 反弹解搜索：无直射解时，用墙体镜像几何生成定向反弹角（直射可行时不浪费算力）
            if (!accepted && (laserShot || dNear <= 560) && (tick - lastBankTick >= 6) && !(active && shotInsideCZ)) {
              lastBankTick = tick;
              const bank = [];
              const bankMaxT = laserShot ? LASER_MAX_T : (hasKillTarget ? 2.4 : 1.9);
              const seenAng = new Set();
              const testAngles = (a0, baseOff) => {
                const offs = [0, -0.024, 0.024, -0.055, 0.055];
                for (let oi = 0; oi < offs.length; oi++) {
                  const a = a0 + offs[oi];
                  const key = Math.round(a * 400);
                  if (seenAng.has(key)) continue;
                  seenAng.add(key);
                  const hit = traceShotAngle(simShot, a, bankMaxT);
                  if (!hit || hit.hitId === me.id) continue;
                  const tkHit = state.tanks.find(t => t.id === hit.hitId);
                  const c = consider({ angle: a, hit, absOffset: baseOff + Math.abs(offs[oi]), tank: tkHit });
                  if (c && c.bounces >= 1) bank.push(c);
                }
              };
              const bankRefs = [];
              for (let ti = 0; ti < ordered.length && ti < 2; ti++) {
                const tk = ordered[ti];
                const cand = [];
                collectBankAngles(wallLines, shotMe.x, shotMe.y, tk.x, tk.y, (laserShot ? LS : BS) * bankMaxT, cand, false);
                for (let i = 0; i < cand.length; i++) {
                  const c = cand[i];
                  if (!segmentClear(wi, shotMe.x, shotMe.y, c.px, c.py, 11)) continue;
                  if (!segmentClear(wi, c.px, c.py, tk.x, tk.y, 11)) continue;
                  bankRefs.push({ a: c.a, len: c.len, off: 0 });
                }
              }
              bankRefs.sort((a, b) => a.len - b.len);
              const seenRef = new Set();
              let testedRef = 0;
              for (let i = 0; i < bankRefs.length && testedRef < 16; i++) {
                const key = Math.round(bankRefs[i].a * 70);
                if (seenRef.has(key)) continue;
                seenRef.add(key);
                testAngles(bankRefs[i].a, 0);
                testedRef++;
              }
              // 两次反弹：仅击杀窗口（目标 1 HP）时展开少量最短候选
              if (!bank.length && hasKillTarget) {
                const cand2 = [];
                for (let ti = 0; ti < ordered.length && ti < 2; ti++) {
                  const tk = ordered[ti];
                  if (tk.hp !== 1) continue;
                  collectBankAngles(wallLines, shotMe.x, shotMe.y, tk.x, tk.y, (laserShot ? LS : BS) * bankMaxT, cand2, true);
                  for (let i = 0; i < cand2.length; i++) {
                    const c = cand2[i];
                    if (!segmentClear(wi, shotMe.x, shotMe.y, c.px, c.py, 11)) continue;
                    if (!segmentClear(wi, c.px, c.py, c.qx, c.qy, 11)) continue;
                    if (!segmentClear(wi, c.qx, c.qy, tk.x, tk.y, 11)) continue;
                    bankRefs.push({ a: c.a, len: c.len, off: 0.02 });
                  }
                }
                bankRefs.sort((a, b) => a.len - b.len);
                const seen2 = new Set();
                let tried2 = 0;
                for (let i = 0; i < bankRefs.length && tried2 < 5; i++) {
                  if (bankRefs[i].off === 0) continue;
                  const key = Math.round(bankRefs[i].a * 70);
                  if (seen2.has(key)) continue;
                  seen2.add(key);
                  testAngles(bankRefs[i].a, bankRefs[i].off);
                  tried2++;
                }
              }
              // 兜底：几何候选未命中时保留低频全圆扫描（覆盖移动目标与多反弹路径）
              if (!bank.length && (tick - lastBlindTick >= 20)) {
                lastBlindTick = tick;
                const BN = 72;
                for (let k = 0; k < BN; k++) {
                  const a = k * TAU / BN;
                  const key = Math.round(a * 400);
                  if (seenAng.has(key)) continue;
                  seenAng.add(key);
                  const hit = traceShotAngle(simShot, a, laserShot ? LASER_MAX_T : (hasKillTarget ? 2.0 : 1.7));
                  if (!hit || hit.hitId === me.id) continue;
                  const tkHit = state.tanks.find(t => t.id === hit.hitId);
                  const c = consider({
                    angle: a, hit, tank: tkHit,
                    absOffset: Math.abs(angleDiff(a, primary ? Math.atan2(primary.y - me.y, primary.x - me.x) : a))
                  });
                  if (c && c.bounces >= 1) bank.push(c);
                }
              }
              if (bank.length) accepted = pickFromList(bank);
            }

            if (accepted) {
              aim = accepted.angle;
              fire = true;
              lastFireTime = now;
              lastFireTick = tick;
            }
          }
        }

        return { moveAngle, aim, fire };
      }

      return { decide };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
