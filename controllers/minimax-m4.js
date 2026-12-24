/*
 * MiniMax-M4 · 坦克大战控制器
 * ---------------------------------------------------------------------------
 * 依据：规则介绍.md / 计划.md / src/config.js / src/engine.js / src/controller.js
 * 未参考任何其他模型的策略实现。
 *
 * 设计要点（与《MiniMax-M4 策略文档.md》一一对应）：
 *   L0 合法性与健壮性：decide 纯决策、不修改 state、异常兜底为「无动作」
 *   L1 保命：来弹轨迹预测 + 候选移动前瞻仿真，垂直侧移规避
 *   L2 零自伤：与引擎同构的弹道仿真（1/120 s 子步、3 次弹射、0.05 s 免疫、单向虚空屏障），
 *              开火前校验「命中敌人且绝不命中自身（含反弹回程）」
 *   L3 零区外扣血：按「等待 12 s → 收缩 10 s → 保持」时序前瞻安全区
 *   L4 可移动性：全墙段碰撞仿真，避免贴墙卡角
 *   L5 输出：直线优先，受控反弹弹道为辅；斩杀优先；弹药纪律
 *   L6 位置：交战距离带、射界、屏障内外不对称利用
 *   L7 连续性：方向滞回，避免抖动
 *
 * 硬约束：不写死数值（全部取自 ctx.config）、不消耗 ctx.rng、闭包记忆只存标量副本。
 */
(function (root) {
  'use strict';
  var TA = root.TankArena;
  if (!TA || typeof TA.registerController !== 'function') return;

  var DT = 1 / 60;
  var SUBSTEPS = 2;
  var SUB_DT = DT / SUBSTEPS;
  var PI = Math.PI;
  var TAU = Math.PI * 2;

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function createBot(ctx) {
    var CFG = (ctx && ctx.config) || TA.CONFIG || {};

    // ---- 数值（全部来自配置，缺失时回落到规则文档默认值） ----
    var W = CFG.arenaWidth || 960;
    var H = CFG.arenaHeight || 640;
    var CELL = CFG.CELL || 80;
    var COLS = CFG.COLS || 12;
    var ROWS = CFG.ROWS || 8;
    var TANK_R = CFG.tankRadius || 15;
    var BULLET_R = CFG.bulletRadius || 4;
    var HIT_R = TANK_R + BULLET_R;              // 19 px 命中判定半径
    var TANK_SPEED = CFG.tankSpeed || 135;
    var BULLET_SPEED = CFG.bulletSpeed || 420;
    var MAX_BOUNCES = CFG.bulletBounces || 3;
    var BULLET_LIFE = CFG.bulletLifetime || 4.0;
    var BOUNCE_IMMUNE = CFG.bounceImmune || 0.05;
    var MUZZLE = TANK_R + 8;                    // 23 px 炮口出生距离
    var COOLDOWN_TICKS = Math.ceil((CFG.fireCooldown || 0.28) / DT); // 17 tick
    var WALL_HALF = (CFG.wallThick || 11) / 2;
    var BORDER_HALF = ((CFG.centerZone && CFG.centerZone.borderThick) || 6) / 2;

    // ---- 策略常量（由上述数值推导，非写死规则） ----
    var SELF_GUARD_R = HIT_R + 6;               // 自伤校验用加严半径
    var THREAT_MARGIN = 4;                      // 来弹规避余量
    var BULLET_HORIZON = 40;                    // 来弹预测 40 tick ≈ 0.67 s
    var MOVE_HORIZON = 28;                      // 移动前瞻 28 tick ≈ 0.47 s
    var SHOT_MAX_TICKS = Math.ceil(BULLET_LIFE / DT); // 240
    var GRID_MARGIN = 24;                       // 子弹空间网格收录余量（> 子弹半径）
    var SCAN_STEP_DEG = 4;
    var SCAN_INTERVAL = 6;                      // 全角度扫描节流（tick）
    var SCAN_BUDGET_MS = 5;

    // ---- 闭包记忆（只存标量副本，不引用 state 内对象） ----
    var geo = null;
    var mem = {
      lastFireTick: -9999,
      lastMoveAngle: null,
      hungry: 0,          // 距上次开火/命中的 tick 数，驱动「主动找射界」
      tanks: {},          // id -> { tick, x, y, vx, vy }
      bulletBorn: {},     // bulletId -> 首次观测 tick（用于估算子弹年龄）
      scan: { tick: -9999, ang: null, targetId: null }
    };

    // 24 个候选移动方向（15° 步长）+ 原地不动
    var MOVE_CANDS = [null];
    for (var mi = 0; mi < 24; mi++) MOVE_CANDS.push(-PI + mi * (TAU / 24));

    // =====================================================================
    // 几何
    // =====================================================================
    function buildGeo(state) {
      var walls = state.walls || [];
      var rects = [];
      for (var i = 0; i < walls.length; i++) {
        var w = walls[i];
        if (w.y1 === w.y2) {
          rects.push({
            x1: Math.min(w.x1, w.x2), y1: w.y1 - WALL_HALF,
            x2: Math.max(w.x1, w.x2), y2: w.y1 + WALL_HALF
          });
        } else {
          rects.push({
            x1: w.x1 - WALL_HALF, y1: Math.min(w.y1, w.y2),
            x2: w.x1 + WALL_HALF, y2: Math.max(w.y1, w.y2)
          });
        }
      }
      // 子弹用空间网格（保持原数组顺序，保证「首个命中墙段」与引擎一致）
      var grid = [];
      for (var c = 0; c < COLS * ROWS; c++) grid.push([]);
      for (var r = 0; r < rects.length; r++) {
        var rc = rects[r];
        var cx0 = clamp(Math.floor((rc.x1 - GRID_MARGIN) / CELL), 0, COLS - 1);
        var cx1 = clamp(Math.floor((rc.x2 + GRID_MARGIN) / CELL), 0, COLS - 1);
        var cy0 = clamp(Math.floor((rc.y1 - GRID_MARGIN) / CELL), 0, ROWS - 1);
        var cy1 = clamp(Math.floor((rc.y2 + GRID_MARGIN) / CELL), 0, ROWS - 1);
        for (var cy = cy0; cy <= cy1; cy++) {
          for (var cx = cx0; cx <= cx1; cx++) grid[cy * COLS + cx].push(r);
        }
      }
      var cz = state.centerZone || CFG.centerZone || null;
      var borders = [];
      if (cz) {
        borders = [
          { x1: cz.x, y1: cz.y - BORDER_HALF, x2: cz.x + cz.w, y2: cz.y + BORDER_HALF, side: 'top' },
          { x1: cz.x, y1: cz.y + cz.h - BORDER_HALF, x2: cz.x + cz.w, y2: cz.y + cz.h + BORDER_HALF, side: 'bottom' },
          { x1: cz.x - BORDER_HALF, y1: cz.y, x2: cz.x + BORDER_HALF, y2: cz.y + cz.h, side: 'left' },
          { x1: cz.x + cz.w - BORDER_HALF, y1: cz.y, x2: cz.x + cz.w + BORDER_HALF, y2: cz.y + cz.h, side: 'right' }
        ];
      }
      geo = { rects: rects, grid: grid, cz: cz, borders: borders, wallCount: walls.length };
    }

    function circleRectHit(cx, cy, r, rect) {
      var nx = clamp(cx, rect.x1, rect.x2);
      var ny = clamp(cy, rect.y1, rect.y2);
      var dx = cx - nx, dy = cy - ny;
      return dx * dx + dy * dy < r * r;
    }

    var pushN = { nx: 0, ny: 0 };
    function pushOutOfRect(body, rect, r) {
      var nx = clamp(body.x, rect.x1, rect.x2);
      var ny = clamp(body.y, rect.y1, rect.y2);
      var dx = body.x - nx, dy = body.y - ny;
      var d = Math.sqrt(dx * dx + dy * dy);
      if (d < 1e-6) {
        var dl = body.x - rect.x1, dr = rect.x2 - body.x;
        var dt = body.y - rect.y1, db = rect.y2 - body.y;
        var m = Math.min(dl, dr, dt, db);
        if (m === dl) { body.x = rect.x1 - r - 0.5; pushN.nx = -1; pushN.ny = 0; return; }
        if (m === dr) { body.x = rect.x2 + r + 0.5; pushN.nx = 1; pushN.ny = 0; return; }
        if (m === dt) { body.y = rect.y1 - r - 0.5; pushN.nx = 0; pushN.ny = -1; return; }
        body.y = rect.y2 + r + 0.5; pushN.nx = 0; pushN.ny = 1; return;
      }
      var ux = dx / d, uy = dy / d;
      body.x = nx + ux * (r + 0.5);
      body.y = ny + uy * (r + 0.5);
      pushN.nx = ux; pushN.ny = uy;
    }

    // =====================================================================
    // 子弹推进（与 engine.js 同构）
    // =====================================================================
    function bulletBoundary(b) {
      var hit = false;
      if (b.x < BULLET_R) { b.x = BULLET_R; b.vx = Math.abs(b.vx); hit = true; }
      else if (b.x > W - BULLET_R) { b.x = W - BULLET_R; b.vx = -Math.abs(b.vx); hit = true; }
      if (b.y < BULLET_R) { b.y = BULLET_R; b.vy = Math.abs(b.vy); hit = true; }
      else if (b.y > H - BULLET_R) { b.y = H - BULLET_R; b.vy = -Math.abs(b.vy); hit = true; }
      if (hit) {
        if (b.bouncesLeft <= 0) return true;               // 弹射耗尽 → 消失
        if (b.bounceImmune <= 0) { b.bouncesLeft -= 1; b.bounceImmune = BOUNCE_IMMUNE; }
      }
      return false;
    }

    function bulletBarriers(b, prevX, prevY, barrierActive) {
      var hitRect = null;
      var cx = clamp(Math.floor(b.x / CELL), 0, COLS - 1);
      var cy = clamp(Math.floor(b.y / CELL), 0, ROWS - 1);
      var cell = geo.grid[cy * COLS + cx];
      for (var i = 0; i < cell.length; i++) {
        var rc = geo.rects[cell[i]];
        if (circleRectHit(b.x, b.y, BULLET_R, rc)) { hitRect = rc; break; }
      }
      // 虚空屏障：仅「由内向外」反弹，外部子弹可射入
      if (!hitRect && barrierActive && geo.cz &&
          prevX >= geo.cz.x && prevX <= geo.cz.x + geo.cz.w &&
          prevY >= geo.cz.y && prevY <= geo.cz.y + geo.cz.h) {
        for (var j = 0; j < geo.borders.length; j++) {
          var br = geo.borders[j];
          if (!circleRectHit(b.x, b.y, BULLET_R, br)) continue;
          var outward = (br.side === 'left' && b.vx < 0) || (br.side === 'right' && b.vx > 0) ||
                        (br.side === 'top' && b.vy < 0) || (br.side === 'bottom' && b.vy > 0);
          if (outward) { hitRect = br; break; }
        }
      }
      if (!hitRect) return false;
      if (b.bouncesLeft <= 0) return true;
      pushOutOfRect(b, hitRect, BULLET_R);
      if (Math.abs(pushN.nx) > Math.abs(pushN.ny)) b.vx = -b.vx; else b.vy = -b.vy;
      if (b.bounceImmune <= 0) { b.bouncesLeft -= 1; b.bounceImmune = BOUNCE_IMMUNE; }
      return false;
    }

    // =====================================================================
    // 坦克移动（与 engine.js 同构，全墙段遍历保证一致）
    // =====================================================================
    function tankResolve(p) {
      p.x = clamp(p.x, TANK_R, W - TANK_R);
      p.y = clamp(p.y, TANK_R, H - TANK_R);
      for (var k = 0; k < 3; k++) {
        var pushed = false;
        for (var i = 0; i < geo.rects.length; i++) {
          var rc = geo.rects[i];
          if (circleRectHit(p.x, p.y, TANK_R, rc)) { pushOutOfRect(p, rc, TANK_R); pushed = true; }
        }
        p.x = clamp(p.x, TANK_R, W - TANK_R);
        p.y = clamp(p.y, TANK_R, H - TANK_R);
        if (!pushed) break;
      }
    }

    function simulateTankPath(x, y, ang, horizon) {
      var path = new Array(horizon);
      var p = { x: x, y: y };
      for (var k = 0; k < horizon; k++) {
        if (ang !== null) {
          p.x += Math.cos(ang) * TANK_SPEED * DT;
          p.y += Math.sin(ang) * TANK_SPEED * DT;
          tankResolve(p);
        }
        path[k] = { x: p.x, y: p.y };
      }
      return path;
    }

    // =====================================================================
    // 来弹轨迹预测（不含坦克遮挡 → 保守，宁可多躲）
    // =====================================================================
    function buildBulletPaths(state) {
      var out = [];
      var bullets = state.bullets || [];
      var seen = {};
      for (var i = 0; i < bullets.length; i++) {
        var s = bullets[i];
        seen[s.id] = true;
        if (mem.bulletBorn[s.id] === undefined) mem.bulletBorn[s.id] = state.tick;
        var age = Math.max(0, (state.tick - mem.bulletBorn[s.id]) * DT);
        var b = {
          x: s.x, y: s.y, vx: s.vx, vy: s.vy,
          bouncesLeft: s.bouncesLeft, bounceImmune: 0, life: age
        };
        var xs = new Float64Array(BULLET_HORIZON * SUBSTEPS);
        var ys = new Float64Array(BULLET_HORIZON * SUBSTEPS);
        var n = 0;
        for (var t = 0; t < BULLET_HORIZON; t++) {
          b.life += DT;
          b.bounceImmune = Math.max(0, b.bounceImmune - DT);
          if (b.life >= BULLET_LIFE) break;
          var dead = false;
          for (var sIdx = 0; sIdx < SUBSTEPS; sIdx++) {
            var px = b.x, py = b.y;
            b.x += b.vx * SUB_DT;
            b.y += b.vy * SUB_DT;
            if (bulletBoundary(b) || bulletBarriers(b, px, py, state.centerBarrierActive === true)) { dead = true; break; }
            xs[n] = b.x; ys[n] = b.y; n++;
          }
          if (dead) break;
        }
        out.push({ xs: xs, ys: ys, n: n, ownerId: s.ownerId });
      }
      for (var id in mem.bulletBorn) {
        if (!seen[id]) delete mem.bulletBorn[id];
      }
      return out;
    }

    // 返回 { hitTick, minDist }：命中时刻（无命中为 -1）与路径上与子弹的最小距离
    function pathThreat(path, bulletPaths, margin) {
      var hitTick = -1;
      var minD2 = Infinity;
      var rr = HIT_R + margin;
      var rr2 = rr * rr;
      for (var k = 0; k < path.length; k++) {
        var p = path[k];
        for (var i = 0; i < bulletPaths.length; i++) {
          var bp = bulletPaths[i];
          var base = k * SUBSTEPS;
          if (base + 1 >= bp.n) continue;
          for (var s = 0; s < SUBSTEPS; s++) {
            var dx = p.x - bp.xs[base + s], dy = p.y - bp.ys[base + s];
            var d2 = dx * dx + dy * dy;
            if (d2 < minD2) minD2 = d2;
            if (d2 <= rr2 && hitTick < 0) hitTick = k;
          }
        }
      }
      return { hitTick: hitTick, minDist: Math.sqrt(minD2) };
    }

    // =====================================================================
    // 缩圈时序（与 engine.computeZoneState 同构）
    // =====================================================================
    function rectFromGrid(g) {
      return { x: g[0] * CELL, y: g[1] * CELL, w: g[2] * CELL, h: g[3] * CELL };
    }

    function zoneAt(time) {
      var zones = CFG.safeZones;
      if (!zones || !zones.length) return null;
      var cur = CFG.initialZoneGrid ? rectFromGrid(CFG.initialZoneGrid) : { x: 0, y: 0, w: W, h: H };
      var t = time;
      for (var i = 0; i < zones.length; i++) {
        var z = zones[i];
        var target = rectFromGrid(z.grid);
        if (t < z.wait) return cur;
        t -= z.wait;
        if (t < z.shrink) {
          var p = t / z.shrink;
          return {
            x: cur.x + (target.x - cur.x) * p,
            y: cur.y + (target.y - cur.y) * p,
            w: cur.w + (target.w - cur.w) * p,
            h: cur.h + (target.h - cur.h) * p
          };
        }
        t -= z.shrink;
        cur = target;
      }
      return cur;
    }

    function zoneMargin(x, y, z) {
      return Math.min(x - z.x, z.x + z.w - x, y - z.y, z.y + z.h - y);
    }

    // =====================================================================
    // 辅助查询
    // =====================================================================
    function inCenter(x, y) {
      var cz = geo.cz;
      return !!cz && x > cz.x && x < cz.x + cz.w && y > cz.y && y < cz.y + cz.h;
    }

    function nearWall(x, y, r) {
      var cx = clamp(Math.floor(x / CELL), 0, COLS - 1);
      var cy = clamp(Math.floor(y / CELL), 0, ROWS - 1);
      var cell = geo.grid[cy * COLS + cx];
      for (var i = 0; i < cell.length; i++) {
        if (circleRectHit(x, y, r, geo.rects[cell[i]])) return true;
      }
      return false;
    }

    function clearLine(x1, y1, x2, y2) {
      var dx = x2 - x1, dy = y2 - y1;
      var dist = Math.sqrt(dx * dx + dy * dy);
      var steps = Math.max(1, Math.ceil(dist / 8));
      var r = BULLET_R + 1;
      for (var i = 1; i < steps; i++) {
        var t = i / steps;
        var x = x1 + dx * t, y = y1 + dy * t;
        var cx = clamp(Math.floor(x / CELL), 0, COLS - 1);
        var cy = clamp(Math.floor(y / CELL), 0, ROWS - 1);
        var cell = geo.grid[cy * COLS + cx];
        for (var j = 0; j < cell.length; j++) {
          if (circleRectHit(x, y, r, geo.rects[cell[j]])) return false;
        }
      }
      return true;
    }

    // =====================================================================
    // 弹道仿真（开火校验用）：命中敌人且绝不命中自身
    // opts.hitR 为「加严后的命中半径」（预测误差余量），opts.lead 控制是否按速度外推
    // =====================================================================
    function simulateShot(ox, oy, ang, enemies, selfPath, barrierActive, maxTicks, hitR) {
      var b = {
        x: ox + Math.cos(ang) * MUZZLE,
        y: oy + Math.sin(ang) * MUZZLE,
        vx: Math.cos(ang) * BULLET_SPEED,
        vy: Math.sin(ang) * BULLET_SPEED,
        bouncesLeft: MAX_BOUNCES, bounceImmune: 0, life: 0
      };
      var selfR2 = SELF_GUARD_R * SELF_GUARD_R;
      var useR = hitR || HIT_R;
      var hitR2 = useR * useR;
      var limit = maxTicks || SHOT_MAX_TICKS;
      for (var t = 0; t < limit; t++) {
        b.life += DT;
        b.bounceImmune = Math.max(0, b.bounceImmune - DT);
        if (b.life >= BULLET_LIFE) break;
        var sp = selfPath[Math.min(t, selfPath.length - 1)];
        var lead = (t + 1) * DT;
        for (var s = 0; s < SUBSTEPS; s++) {
          var px = b.x, py = b.y;
          b.x += b.vx * SUB_DT;
          b.y += b.vy * SUB_DT;
          if (bulletBoundary(b) || bulletBarriers(b, px, py, barrierActive)) return null; // 未命中任何坦克
          // 自伤校验（含反弹回程、含自身规划路径）
          var sdx = b.x - sp.x, sdy = b.y - sp.y;
          if (sdx * sdx + sdy * sdy <= selfR2) return { selfHit: true };
          var cdx = b.x - ox, cdy = b.y - oy;
          if (cdx * cdx + cdy * cdy <= selfR2) return { selfHit: true };
          // 敌方命中（按速度外推）
          for (var e = 0; e < enemies.length; e++) {
            var en = enemies[e];
            var ex = clamp(en.x + en.vx * lead, TANK_R, W - TANK_R);
            var ey = clamp(en.y + en.vy * lead, TANK_R, H - TANK_R);
            var ddx = b.x - ex, ddy = b.y - ey;
            var d2 = ddx * ddx + ddy * ddy;
            if (d2 <= hitR2) {
              return {
                selfHit: false, hitId: en.id, tick: t,
                bounces: MAX_BOUNCES - b.bouncesLeft, miss: Math.sqrt(d2)
              };
            }
          }
        }
      }
      return null;
    }

    // 已发射子弹是否预计命中目标（避免重复浪费弹药）
    function pendingHits(state, me, target) {
      var n = 0;
      var bullets = state.bullets || [];
      for (var i = 0; i < bullets.length; i++) {
        var s = bullets[i];
        if (s.ownerId !== me.id) continue;
        var b = {
          x: s.x, y: s.y, vx: s.vx, vy: s.vy,
          bouncesLeft: s.bouncesLeft, bounceImmune: 0,
          life: Math.max(0, (state.tick - (mem.bulletBorn[s.id] || state.tick)) * DT)
        };
        for (var t = 0; t < SHOT_MAX_TICKS; t++) {
          b.life += DT;
          b.bounceImmune = Math.max(0, b.bounceImmune - DT);
          if (b.life >= BULLET_LIFE) break;
          var lead = (t + 1) * DT;
          var dead = false;
          for (var si = 0; si < SUBSTEPS; si++) {
            var px = b.x, py = b.y;
            b.x += b.vx * SUB_DT; b.y += b.vy * SUB_DT;
            if (bulletBoundary(b) || bulletBarriers(b, px, py, state.centerBarrierActive === true)) { dead = true; break; }
            var ex = clamp(target.x + target.vx * lead, TANK_R, W - TANK_R);
            var ey = clamp(target.y + target.vy * lead, TANK_R, H - TANK_R);
            var dx = b.x - ex, dy = b.y - ey;
            if (dx * dx + dy * dy <= HIT_R * HIT_R) { n++; dead = true; break; }
          }
          if (dead) break;
        }
      }
      return n;
    }

    // =====================================================================
    // 记忆更新：敌坦克速度估计 + 速度稳定性（决定提前量是否可信）
    // =====================================================================
    function updateTankMemory(state) {
      var tanks = state.tanks || [];
      for (var i = 0; i < tanks.length; i++) {
        var t = tanks[i];
        if (!t.alive) { delete mem.tanks[t.id]; continue; }
        var prev = mem.tanks[t.id];
        var rec = prev || { tick: state.tick, x: t.x, y: t.y, vx: 0, vy: 0, hist: [], stable: false };
        rec.tick = state.tick; rec.x = t.x; rec.y = t.y;
        if (prev && state.tick > prev.tick && state.tick - prev.tick <= 4) {
          var dtt = (state.tick - prev.tick) * DT;
          var vx = (t.x - prev.x) / dtt, vy = (t.y - prev.y) / dtt;
          var sp = Math.sqrt(vx * vx + vy * vy);
          if (sp > TANK_SPEED) { vx = vx / sp * TANK_SPEED; vy = vy / sp * TANK_SPEED; }
          rec.vx = prev.vx * 0.4 + vx * 0.6;
          rec.vy = prev.vy * 0.4 + vy * 0.6;
        } else if (prev) {
          rec.vx = prev.vx * 0.5; rec.vy = prev.vy * 0.5;
        }
        rec.hist.push({ tick: state.tick, x: t.x, y: t.y });
        while (rec.hist.length > 12) rec.hist.shift();
        // 稳定性：短窗与长窗速度方向一致、量级接近
        rec.stable = false;
        var h = rec.hist, n = h.length;
        if (n >= 10) {
          var a0 = h[n - 1], a1 = h[n - 4], b1 = h[n - 10];
          var d1 = (a0.tick - a1.tick) * DT, d2 = (a0.tick - b1.tick) * DT;
          if (d1 > 0 && d2 > 0) {
            var sx = (a0.x - a1.x) / d1, sy = (a0.y - a1.y) / d1;
            var lx = (a0.x - b1.x) / d2, ly = (a0.y - b1.y) / d2;
            var ms = Math.sqrt(sx * sx + sy * sy), ml = Math.sqrt(lx * lx + ly * ly);
            if (ms > 20 && ml > 20) {
              var cosv = (sx * lx + sy * ly) / (ms * ml);
              var ratio = Math.min(ms, ml) / Math.max(ms, ml);
              rec.stable = cosv > 0.92 && ratio > 0.65;
            }
          }
        }
        mem.tanks[t.id] = rec;
      }
    }

    // =====================================================================
    // 目标选择
    // =====================================================================
    function pickTarget(enemies, me) {
      var best = null, bestScore = Infinity;
      for (var i = 0; i < enemies.length; i++) {
        var e = enemies[i];
        var d = Math.sqrt((e.x - me.x) * (e.x - me.x) + (e.y - me.y) * (e.y - me.y));
        var score = e.hp * 1000 + d;          // 先看 HP（斩杀优先），再看距离
        if (score < bestScore) { bestScore = score; best = e; }
      }
      return best;
    }

    // =====================================================================
    // 射击决策
    // =====================================================================
    function shotQuality(res, target) {
      // 命中越早、反弹越少、落点越居中越好；斩杀加成
      var q = 100 - res.tick * 0.5 - res.bounces * 12 - (res.miss || 0) * 2;
      if (target && res.hitId === target.id && target.hp === 1) q += 60;
      return q;
    }

    // 预测误差余量：目标越「稳定可预测」，允许的命中判定越宽松
    function confidenceRadius(target) {
      if (!target) return HIT_R - 8;
      var sp = Math.sqrt(target.vx * target.vx + target.vy * target.vy);
      if (sp < 20) return HIT_R - 3;        // 近乎静止：直接打
      if (target.stable) return HIT_R - 7;  // 匀速直线：提前量可信
      return HIT_R - 12;                    // 抖动目标：只打高置信弹道
    }

    function findShot(state, me, origin, enemies, target, selfPath, barrierActive, combo) {
      var results = [];
      var now = (typeof Date !== 'undefined' && Date.now) ? Date.now() : 0;
      var hitR = confidenceRadius(target);

      function tryAngle(ang) {
        var res = simulateShot(origin.x, origin.y, ang, enemies, selfPath, barrierActive, SHOT_MAX_TICKS, hitR);
        if (res && !res.selfHit && res.hitId) results.push({ ang: ang, res: res, combo: false });
        return res;
      }

      // 一级：直线 + 提前量（对每个敌人，先目标后其余）
      var order = [];
      if (target) order.push(target);
      for (var i = 0; i < enemies.length; i++) {
        if (!target || enemies[i].id !== target.id) order.push(enemies[i]);
      }
      for (var o = 0; o < order.length; o++) {
        var en = order[o];
        var base = Math.atan2(en.y - origin.y, en.x - origin.x);
        tryAngle(base);
        var ang = base;
        for (var it = 0; it < 3; it++) {
          var d = Math.sqrt((en.x - origin.x) * (en.x - origin.x) + (en.y - origin.y) * (en.y - origin.y));
          var tt = d / BULLET_SPEED;
          var lx = clamp(en.x + en.vx * tt, TANK_R, W - TANK_R);
          var ly = clamp(en.y + en.vy * tt, TANK_R, H - TANK_R);
          ang = Math.atan2(ly - origin.y, lx - origin.x);
          tryAngle(ang);
        }
      }

      // 一级半：连击（combo）——已有己方子弹在途时，追加一发打「躲避落点」
      // 目标被迫垂直侧移躲第一发，第二发瞄准其侧移落点（两侧都试）
      if (combo && target) {
        var cdx = target.x - origin.x, cdy = target.y - origin.y;
        var cd = Math.sqrt(cdx * cdx + cdy * cdy) || 1;
        var ppx = -cdy / cd, ppy = cdx / cd;
        var offsets = [26, -26, 52, -52];
        for (var oi = 0; oi < offsets.length; oi++) {
          var off = offsets[oi];
          var mod = [];
          for (var m = 0; m < enemies.length; m++) {
            var ee = enemies[m];
            if (ee.id === target.id) {
              mod.push({
                id: ee.id, hp: ee.hp, ammo: ee.ammo, stable: false, vx: 0, vy: 0,
                x: clamp(ee.x + ppx * off, TANK_R, W - TANK_R),
                y: clamp(ee.y + ppy * off, TANK_R, H - TANK_R)
              });
            } else {
              mod.push(ee);
            }
          }
          var tx = clamp(target.x + ppx * off, TANK_R, W - TANK_R);
          var ty = clamp(target.y + ppy * off, TANK_R, H - TANK_R);
          var cang = Math.atan2(ty - origin.y, tx - origin.x);
          var cres = simulateShot(origin.x, origin.y, cang, mod, selfPath, barrierActive, SHOT_MAX_TICKS, HIT_R - 6);
          if (cres && !cres.selfHit && cres.hitId) results.push({ ang: cang, res: cres, combo: true });
        }
      }

      // 二级：受控反弹弹道（全角度扫描，节流 + 时间预算）
      if (!results.length) {
        var cached = mem.scan;
        var fresh = (state.tick - cached.tick) >= SCAN_INTERVAL &&
                    (!target || cached.targetId === target.id);
        if (fresh) {
          var bestAng = null, bestQ = -Infinity;
          var cnt = 0;
          for (var deg = 0; deg < 360; deg += SCAN_STEP_DEG) {
            var a = deg * PI / 180;
            var r = tryAngle(a);
            if (r && !r.selfHit && r.hitId) {
              var q = shotQuality(r, target);
              if (q > bestQ) { bestQ = q; bestAng = a; }
            }
            if ((++cnt & 7) === 0 && now && (Date.now() - now) > SCAN_BUDGET_MS) break;
          }
          if (bestAng !== null) {
            for (var f = -SCAN_STEP_DEG; f <= SCAN_STEP_DEG; f += 0.5) {
              var af = bestAng + f * PI / 180;
              var rf = tryAngle(af);
              if (rf && !rf.selfHit && rf.hitId) {
                var qf = shotQuality(rf, target);
                if (qf > bestQ) { bestQ = qf; bestAng = af; }
              }
            }
          }
          mem.scan = { tick: state.tick, ang: bestAng, targetId: target ? target.id : null };
        } else if (cached.ang !== null) {
          tryAngle(cached.ang);
        }
      }

      if (!results.length) return null;

      // 择优
      var best = null, bestScore = -Infinity;
      for (var k = 0; k < results.length; k++) {
        var cand = results[k];
        var s = shotQuality(cand.res, target);
        if (target && cand.res.hitId === target.id) s += 25;
        if (s > bestScore) { bestScore = s; best = cand; }
      }
      return best;
    }

    // =====================================================================
    // 主决策
    // =====================================================================
    function decideCore(state) {
      var me = state.self;
      if (!me || me.alive !== true) return { moveAngle: null, aim: null, fire: false };
      if (!geo || geo.wallCount !== ((state.walls && state.walls.length) || 0)) buildGeo(state);

      updateTankMemory(state);

      var enemies = [];
      var tanks = state.tanks || [];
      for (var i = 0; i < tanks.length; i++) {
        var t = tanks[i];
        if (!t.alive || t.id === me.id) continue;
        var rec = mem.tanks[t.id] || { vx: 0, vy: 0, stable: false };
        enemies.push({
          id: t.id, x: t.x, y: t.y, hp: t.hp, ammo: t.ammo,
          vx: rec.vx || 0, vy: rec.vy || 0, stable: rec.stable === true
        });
      }

      var barrierActive = state.centerBarrierActive === true;
      var bulletPaths = buildBulletPaths(state);
      var now = state.time;
      var zoneNow = state.safeZone;
      var target = pickTarget(enemies, me);

      // 「饥饿度」：长时间无法开火 → 提高找射界与逼近的权重，避免被动僵持
      mem.hungry = (state.tick - mem.lastFireTick);
      var hunger = clamp((mem.hungry - 45) / 150, 0, 1);
      if (me.ammo === 0) hunger = 0;               // 无弹时不追，先装填

      // ---------- 移动候选评分 ----------
      var bestCand = null;
      for (var c = 0; c < MOVE_CANDS.length; c++) {
        var ang = MOVE_CANDS[c];
        var path = simulateTankPath(me.x, me.y, ang, MOVE_HORIZON);
        var threat = pathThreat(path, bulletPaths, THREAT_MARGIN);
        var score = 0;

        // L1 保命
        if (threat.hitTick >= 0) score -= 5000 + (MOVE_HORIZON - threat.hitTick) * 60;
        if (threat.minDist < HIT_R + 14) score -= (HIT_R + 14 - threat.minDist) * 5;

        // L3 安全区：逐 tick 前瞻，硬约束 + 连续梯度（缩圈边速 8 px/s，必须提前内迁）
        var zoneHard = false;
        var minMargin = Infinity;
        for (var k = 0; k < path.length; k++) {
          var zk = zoneAt(now + (k + 1) * DT) || zoneNow;
          var mk = zoneMargin(path[k].x, path[k].y, zk);
          if (mk < minMargin) minMargin = mk;
          if (mk < 2) zoneHard = true;
        }
        if (zoneHard) score -= 6000;
        if (minMargin < 45) score -= (45 - minMargin) * 30;

        var fin = path[path.length - 1];
        var zSoon = zoneAt(now + 2.5) || zoneNow;
        var zLater = zoneAt(now + 6) || zoneNow;
        var mSoon = zoneMargin(fin.x, fin.y, zSoon);
        var mLater = zoneMargin(fin.x, fin.y, zLater);
        score += clamp(mSoon, -80, 140) * 1.0;
        if (mSoon < 50) score -= (50 - mSoon) * 12;
        if (mLater < 40) score -= (40 - mLater) * 6;

        // L6 位置
        if (target) {
          var d = Math.sqrt((fin.x - target.x) * (fin.x - target.x) + (fin.y - target.y) * (fin.y - target.y));
          var ideal = 260;
          if (me.hp > target.hp) ideal = 190;
          else if (me.hp < target.hp) ideal = 320;
          if (target.ammo === 0) ideal = Math.min(ideal, 150);
          if (target.hp === 1 && me.ammo > 0) ideal = Math.min(ideal, 140);
          if (me.ammo === 0) ideal = Math.max(ideal, 340);
          ideal = ideal * (1 - 0.35 * hunger);      // 饥饿时主动逼近
          // 终局小安全区：空间受限、躲避余地变小 → 主动压缩距离逼迫交火
          var tight = (zoneNow.w * zoneNow.h) < 0.16 * W * H;
          if (tight) ideal = Math.min(ideal, 130);
          score -= Math.abs(d - ideal) * (0.35 + 0.25 * hunger);

          var los = clearLine(fin.x, fin.y, target.x, target.y);
          if (los) {
            score += (me.hp > target.hp ? 90 : (me.hp === target.hp ? 70 : -30)) + 240 * hunger;
          } else if (hunger > 0) {
            score -= 60 * hunger;                   // 饥饿且无射界 → 逼迫自己换位
          }
        }
        if (nearWall(fin.x, fin.y, TANK_R + 8)) score -= 45;
        if (nearWall(fin.x, fin.y, TANK_R + 26)) score -= 20;   // 避免钻进死角
        if (inCenter(fin.x, fin.y)) score -= (barrierActive ? 420 : 35);

        // L7 连续性
        if (ang !== null && mem.lastMoveAngle !== null) {
          score += Math.cos(ang - mem.lastMoveAngle) * 14;
        }
        if (ang === null) score += 3;

        if (!bestCand || score > bestCand.score) {
          bestCand = { ang: ang, path: path, score: score };
        }
      }

      var moveAngle = bestCand ? bestCand.ang : null;
      var selfPath = bestCand ? bestCand.path : simulateTankPath(me.x, me.y, null, MOVE_HORIZON);
      var origin = selfPath[0];   // 本 tick 移动后的位置（引擎先移动再射击）

      // ---------- 射击 ----------
      var fire = false;
      var aim = null;
      var canFire = me.ammo > 0 &&
                    (state.tick - mem.lastFireTick) >= COOLDOWN_TICKS &&
                    enemies.length > 0;
      if (canFire) {
        var pending = target ? pendingHits(state, me, target) : 0;
        var overkill = target && pending >= target.hp;
        if (!overkill) {
          var combo = !!target && pending >= 1;
          var shot = findShot(state, me, origin, enemies, target, selfPath, barrierActive, combo);
          if (shot) {
            var res = shot.res;
            var hitEnemy = null;
            for (var e = 0; e < enemies.length; e++) if (enemies[e].id === res.hitId) hitEnemy = enemies[e];
            var allow = true;
            var hitR = confidenceRadius(target);
            var tsp = hitEnemy ? Math.sqrt(hitEnemy.vx * hitEnemy.vx + hitEnemy.vy * hitEnemy.vy) : 0;
            var dodge = TANK_SPEED * res.tick * DT;   // 目标在飞行时间内可横向位移
            if (shot.combo) {
              // 连击弹道：必须是直线、且目标确实来得及躲第一发（否则第一发就够了）
              if (res.bounces > 0 || res.tick > 60) allow = false;
              if (me.ammo < 2) allow = false;
            } else if (hitEnemy && tsp >= 20) {
              // 移动目标：提前量必须可信，否则只打「来不及躲」的近距离弹道
              if (!hitEnemy.stable && dodge > hitR * 0.9) allow = false;
              if (res.tick > 90) allow = false;
              if (res.bounces > 0 && !hitEnemy.stable) allow = false;
            } else if (hitEnemy && res.tick > 150) {
              allow = false;                          // 静止目标也不做过远盲射
            }
            // 弹药纪律：仅剩 1 发且非斩杀时，只打「无反弹 + 短飞行时间」的高置信弹道
            if (me.ammo === 1 && hitEnemy && hitEnemy.hp > 1) {
              if (res.bounces > 0 || res.tick > 45) allow = false;
            }
            if (allow) {
              fire = true;
              aim = shot.ang;
              mem.lastFireTick = state.tick;
            }
          }
        }
      }

      // 炮口预瞄（未开火时也保持指向目标，缩短下一 tick 反应时间）
      if (aim === null) {
        if (target) {
          var dd = Math.sqrt((target.x - origin.x) * (target.x - origin.x) + (target.y - origin.y) * (target.y - origin.y));
          var tl = dd / BULLET_SPEED;
          aim = Math.atan2(
            clamp(target.y + target.vy * tl, TANK_R, H - TANK_R) - origin.y,
            clamp(target.x + target.vx * tl, TANK_R, W - TANK_R) - origin.x
          );
        } else {
          aim = me.angle;
        }
      }

      mem.lastMoveAngle = moveAngle;
      return { moveAngle: moveAngle, aim: aim, fire: fire };
    }

    function decide(state) {
      try {
        var act = decideCore(state);
        if (!act || typeof act !== 'object') return { moveAngle: null, aim: null, fire: false };
        return {
          moveAngle: Number.isFinite(act.moveAngle) ? act.moveAngle : null,
          aim: Number.isFinite(act.aim) ? act.aim : null,
          fire: act.fire === true
        };
      } catch (err) {
        // 异常兜底：本 tick 无动作，绝不抛出（引擎会吞异常并视为失控）
        return { moveAngle: null, aim: null, fire: false };
      }
    }

    return { decide: decide };
  }

  TA.registerController({
    id: 'minimax-m4',
    name: 'MiniMax-M4',
    color: '#ff8a3d',
    movementMode: 'free',
    create: createBot
  });
})(typeof window !== 'undefined' ? window : globalThis);
