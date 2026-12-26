(function (root) {
  'use strict';
  const TA = root.TankArena;
  if (!TA || typeof TA.registerController !== 'function') return;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const TAU = Math.PI * 2;
  const angleDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const dist = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);

  // 基础几何与引擎常量兜底（与 src/config.js 及 src/engine.js 严格一致）
  const DEFAULT_CELL = 80;
  const DEFAULT_COLS = 12;
  const DEFAULT_ROWS = 8;
  const DEFAULT_WALL_THICK = 11;
  const DEFAULT_BORDER_THICK = 6;
  const DEFAULT_TANK_RADIUS = 15;
  const DEFAULT_BULLET_RADIUS = 4;
  const DEFAULT_FIRE_COOLDOWN = 0.4;
  const DEFAULT_BULLET_LIFETIME = 4.0;
  const DEFAULT_BOUNCE_IMMUNE = 0.05;
  const DEFAULT_ZONE_DMG_INTERVAL = 1.5;
  const DEFAULT_SAFE_ZONES = [
    { wait: 12, shrink: 10, grid: [1, 1, 10, 6] },
    { wait: 12, shrink: 10, grid: [2, 2, 8, 4] },
    { wait: 12, shrink: 10, grid: [3, 3, 6, 2] },
    { wait: 12, shrink: 10, grid: [4, 3, 4, 2] }
  ];

  const TICK_DT = 1 / 60;
  const SUBSTEPS = 2;
  const SUB_DT = TICK_DT / SUBSTEPS;

  // 32 个 360° 均匀采样移动方向（每 11.25°）
  const MOVE_ANGLE_COUNT = 32;
  const MOVE_ANGLE_STEP = TAU / MOVE_ANGLE_COUNT;
  const MOVE_DIRS = [];
  for (let i = 0; i < MOVE_ANGLE_COUNT; i++) {
    MOVE_DIRS.push(i * MOVE_ANGLE_STEP);
  }

  // 构建空间分桶墙体索引，将单步碰撞查询降至 O(1~3)
  function buildWallIndex(walls, wallThick, cols, rows, cell) {
    const h = wallThick / 2;
    const rects = new Array(walls.length);
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      if (w.y1 === w.y2) {
        rects[i] = {
          x1: Math.min(w.x1, w.x2),
          y1: w.y1 - h,
          x2: Math.max(w.x1, w.x2),
          y2: w.y1 + h,
          horiz: true
        };
      } else {
        rects[i] = {
          x1: w.x1 - h,
          y1: Math.min(w.y1, w.y2),
          x2: w.x1 + h,
          y2: Math.max(w.y1, w.y2),
          horiz: false
        };
      }
    }

    const buckets = new Array(cols * rows);
    for (let i = 0; i < buckets.length; i++) buckets[i] = [];
    const MARGIN = 24;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const c0 = clamp(Math.floor((r.x1 - MARGIN) / cell), 0, cols - 1);
      const c1 = clamp(Math.floor((r.x2 + MARGIN) / cell), 0, cols - 1);
      const r0 = clamp(Math.floor((r.y1 - MARGIN) / cell), 0, rows - 1);
      const r1 = clamp(Math.floor((r.y2 + MARGIN) / cell), 0, rows - 1);
      for (let ry = r0; ry <= r1; ry++) {
        for (let cx = c0; cx <= c1; cx++) {
          buckets[ry * cols + cx].push(i);
        }
      }
    }

    return { rects, buckets, cols, rows, cell };
  }

  function buildCenterBorderRects(cz, borderThick) {
    const h = borderThick / 2;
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
    const dx = cx - nx;
    const dy = cy - ny;
    return dx * dx + dy * dy < r * r;
  }

  function findWallRect(wi, x, y, r) {
    const cx = clamp(Math.floor(x / wi.cell), 0, wi.cols - 1);
    const cy = clamp(Math.floor(y / wi.cell), 0, wi.rows - 1);
    const list = wi.buckets[cy * wi.cols + cx];
    for (let i = 0; i < list.length; i++) {
      const rect = wi.rects[list[i]];
      if (circleRectHit(x, y, r, rect)) return rect;
    }
    return null;
  }

  function pushOutOfRectInto(body, rect, r, out) {
    const nx = clamp(body.x, rect.x1, rect.x2);
    const ny = clamp(body.y, rect.y1, rect.y2);
    const dx = body.x - nx;
    const dy = body.y - ny;
    const d = Math.hypot(dx, dy);
    if (d < 1e-6) {
      const dl = body.x - rect.x1;
      const dr = rect.x2 - body.x;
      const dt = body.y - rect.y1;
      const db = rect.y2 - body.y;
      const m = Math.min(dl, dr, dt, db);
      if (m === dl) { body.x = rect.x1 - r - 0.5; out.nx = -1; out.ny = 0; return; }
      if (m === dr) { body.x = rect.x2 + r + 0.5; out.nx = 1; out.ny = 0; return; }
      if (m === dt) { body.y = rect.y1 - r - 0.5; out.nx = 0; out.ny = -1; return; }
      body.y = rect.y2 + r + 0.5;
      out.nx = 0; out.ny = 1;
      return;
    }
    const ux = dx / d;
    const uy = dy / d;
    body.x = nx + ux * (r + 0.5);
    body.y = ny + uy * (r + 0.5);
    out.nx = ux; out.ny = uy;
  }

  function resolveTankWalls(body, wi, W, H, r) {
    const out = { nx: 0, ny: 0 };
    body.x = clamp(body.x, r, W - r);
    body.y = clamp(body.y, r, H - r);
    for (let k = 0; k < 3; k++) {
      let pushed = false;
      const cx = clamp(Math.floor(body.x / wi.cell), 0, wi.cols - 1);
      const cy = clamp(Math.floor(body.y / wi.cell), 0, wi.rows - 1);
      const list = wi.buckets[cy * wi.cols + cx];
      for (let i = 0; i < list.length; i++) {
        const rect = wi.rects[list[i]];
        if (circleRectHit(body.x, body.y, r, rect)) {
          pushOutOfRectInto(body, rect, r, out);
          pushed = true;
        }
      }
      body.x = clamp(body.x, r, W - r);
      body.y = clamp(body.y, r, H - r);
      if (!pushed) break;
    }
  }

  function insideRect(x, y, rect, pad) {
    const p = pad || 0;
    return x >= rect.x + p && x <= rect.x + rect.w - p &&
           y >= rect.y + p && y <= rect.y + rect.h - p;
  }

  function zoneMargin(x, y, rect) {
    return Math.min(x - rect.x, rect.x + rect.w - x, y - rect.y, rect.y + rect.h - y);
  }

  function distToRect(x, y, rect) {
    const dx = x < rect.x ? rect.x - x : (x > rect.x + rect.w ? x - (rect.x + rect.w) : 0);
    const dy = y < rect.y ? rect.y - y : (y > rect.y + rect.h ? y - (rect.y + rect.h) : 0);
    return Math.hypot(dx, dy);
  }

  function insetRect(r, pad) {
    const p = Math.min(pad, r.w * 0.4, r.h * 0.4);
    return { x: r.x + p, y: r.y + p, w: Math.max(0, r.w - p * 2), h: Math.max(0, r.h - p * 2) };
  }

  function nearestPointInRect(x, y, rect, pad) {
    const r = insetRect(rect, pad || 0);
    return { x: clamp(x, r.x, r.x + r.w), y: clamp(y, r.y, r.y + r.h) };
  }

  function segmentIntersectsRect(x1, y1, x2, y2, rect) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    let t0 = 0;
    let t1 = 1;
    const checks = [
      [-dx, x1 - rect.x1],
      [dx, rect.x2 - x1],
      [-dy, y1 - rect.y1],
      [dy, rect.y2 - y1]
    ];
    for (let i = 0; i < 4; i++) {
      const p = checks[i][0];
      const q = checks[i][1];
      if (Math.abs(p) < 1e-8) {
        if (q < 0) return false;
      } else {
        const r = q / p;
        if (p < 0) {
          if (r > t1) return false;
          if (r > t0) t0 = r;
        } else {
          if (r < t0) return false;
          if (r < t1) t1 = r;
        }
      }
    }
    return t0 <= t1;
  }

  function hasClearLOS(x1, y1, x2, y2, wallRects) {
    for (let i = 0; i < wallRects.length; i++) {
      if (segmentIntersectsRect(x1, y1, x2, y2, wallRects[i])) return false;
    }
    return true;
  }

  function clearanceAt(wi, x, y) {
    let best = Infinity;
    const rects = wi.rects;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const dx = x < r.x1 ? r.x1 - x : (x > r.x2 ? x - r.x2 : 0);
      const dy = y < r.y1 ? r.y1 - y : (y > r.y2 ? y - r.y2 : 0);
      const d = Math.hypot(dx, dy);
      if (d < best) best = d;
    }
    return best;
  }

  // 评估某点在 8 方向上 0.6s 内的可逃逸通道数（防止被困死角/口袋）
  function escapeCount(wi, x, y, zone, tankSpeed, W, H, tankRadius) {
    let count = 0;
    const padR = tankRadius + 2;
    for (let k = 0; k < 8; k++) {
      const a = k * (Math.PI / 4);
      const ux = Math.cos(a);
      const uy = Math.sin(a);
      let ok = true;
      for (let j = 1; j <= 4; j++) {
        const t = j * 0.15;
        const px = x + ux * tankSpeed * t;
        const py = y + uy * tankSpeed * t;
        if (px < padR || px > W - padR || py < padR || py > H - padR || findWallRect(wi, px, py, padR)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const ex = x + ux * tankSpeed * 0.6;
        const ey = y + uy * tankSpeed * 0.6;
        if (zoneMargin(ex, ey, zone) >= 0) count += 1;
      }
    }
    return count;
  }

  // 构建 12x8 格点导航图（仅考虑真实墙体，中心虚空屏障不阻挡坦克通行）
  function buildNavAdj(wallRects, cols, rows, cell) {
    const adj = new Array(cols * rows);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const idx = y * cols + x;
        const list = [];
        const cx = (x + 0.5) * cell;
        const cy = (y + 0.5) * cell;
        const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        for (let k = 0; k < 4; k++) {
          const nx = x + dirs[k][0];
          const ny = y + dirs[k][1];
          if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
          const tx = (nx + 0.5) * cell;
          const ty = (ny + 0.5) * cell;
          if (hasClearLOS(cx, cy, tx, ty, wallRects)) {
            list.push(ny * cols + nx);
          }
        }
        adj[idx] = list;
      }
    }
    return adj;
  }

  function bfsNextStep(sx, sy, isGoalCell, adj, cols, rows, cell) {
    const gx0 = clamp(Math.floor(sx / cell), 0, cols - 1);
    const gy0 = clamp(Math.floor(sy / cell), 0, rows - 1);
    const start = gy0 * cols + gx0;
    if (isGoalCell(gx0, gy0)) return null;

    const total = cols * rows;
    const prev = new Int16Array(total);
    prev.fill(-1);
    const queue = new Int16Array(total);
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    prev[start] = start;
    let found = -1;

    while (head < tail) {
      const cur = queue[head++];
      const neighbors = adj[cur];
      for (let i = 0; i < neighbors.length; i++) {
        const nxt = neighbors[i];
        if (prev[nxt] !== -1) continue;
        prev[nxt] = cur;
        const nx = nxt % cols;
        const ny = (nxt - nx) / cols;
        if (isGoalCell(nx, ny)) {
          found = nxt;
          break;
        }
        queue[tail++] = nxt;
      }
      if (found !== -1) break;
    }

    if (found === -1) return null;
    let step = found;
    while (prev[step] !== start && prev[step] !== step) {
      step = prev[step];
    }
    const tx = ((step % cols) + 0.5) * cell;
    const ty = (Math.floor(step / cols) + 0.5) * cell;
    return { x: tx, y: ty, dist: dist(sx, sy, tx, ty) };
  }

  function getStageTargetRect(stage, safeZones, cell) {
    const idx = clamp((stage || 1) - 1, 0, safeZones.length - 1);
    const g = safeZones[idx].grid;
    return { x: g[0] * cell, y: g[1] * cell, w: g[2] * cell, h: g[3] * cell };
  }

  TA.registerController({
    id: 'gemini',
    name: 'Gemini',
    color: '#ffd93d',
    movementMode: 'free',
    create(ctx) {
      const cfg = (ctx && ctx.config) || {};
      const cell = cfg.CELL || DEFAULT_CELL;
      const cols = cfg.COLS || DEFAULT_COLS;
      const rows = cfg.ROWS || DEFAULT_ROWS;
      const wallThick = cfg.wallThick || DEFAULT_WALL_THICK;
      const borderThick = (cfg.centerZone && cfg.centerZone.borderThick) || DEFAULT_BORDER_THICK;
      const tankRadius = cfg.tankRadius || DEFAULT_TANK_RADIUS;
      const bulletRadius = cfg.bulletRadius || DEFAULT_BULLET_RADIUS;
      const hitRadius = tankRadius + bulletRadius;
      const muzzleOffset = tankRadius + 8;
      const fireCooldown = cfg.fireCooldown || DEFAULT_FIRE_COOLDOWN;
      const bulletLifetime = cfg.bulletLifetime || DEFAULT_BULLET_LIFETIME;
      const bounceImmune = cfg.bounceImmune || DEFAULT_BOUNCE_IMMUNE;
      const zoneDmgInterval = cfg.zoneDamageInterval || DEFAULT_ZONE_DMG_INTERVAL;
      const safeZones = Array.isArray(cfg.safeZones) && cfg.safeZones.length > 0
        ? cfg.safeZones
        : DEFAULT_SAFE_ZONES;

      // 静态几何缓存
      let cachedWallsLen = -1;
      let wi = null;
      let borderRects = null;
      let cachedCzKey = '';
      let navAdj = null;

      // 局内状态记忆（检测到新开局时重置）
      let lastTick = -1;
      let prevAmmo = null;
      let estFireCooldown = 0;
      let estZoneTimer = 0;
      let prevSelfX = null;
      let prevSelfY = null;
      let prevTriedMove = false;
      let stuckTicks = 0;
      let lastMoveAngle = null;
      let strafeDir = 1;
      let strafeFlipTimer = 1.6;
      let prevHpSig = null;
      let lastProgressTime = 0;
      let lastBankSweepTick = -100;
      const enemyTracker = new Map();
      const bulletTracker = new Map();
      const stepPosX = new Float64Array(96);
      const stepPosY = new Float64Array(96);

      function resetInternalState() {
        prevAmmo = null;
        estFireCooldown = 0;
        estZoneTimer = 0;
        prevSelfX = null;
        prevSelfY = null;
        prevTriedMove = false;
        stuckTicks = 0;
        lastMoveAngle = null;
        strafeDir = 1;
        strafeFlipTimer = 1.6;
        prevHpSig = null;
        lastProgressTime = 0;
        lastBankSweepTick = -100;
        enemyTracker.clear();
        bulletTracker.clear();
      }

      function ensureGeometry(state) {
        if (!wi || state.walls.length !== cachedWallsLen) {
          cachedWallsLen = state.walls.length;
          wi = buildWallIndex(state.walls, wallThick, cols, rows, cell);
          navAdj = buildNavAdj(wi.rects, cols, rows, cell);
        }
        if (state.centerZone) {
          const cz = state.centerZone;
          const key = `${cz.x},${cz.y},${cz.w},${cz.h}`;
          if (!borderRects || key !== cachedCzKey) {
            cachedCzKey = key;
            borderRects = buildCenterBorderRects(cz, borderThick);
          }
        }
      }

      // 与 src/engine.js 完全同构的子弹推演
      function simulateBulletSamples(ox, oy, vx0, vy0, bouncesLeft0, life0, immune0, cz, barrierActive, W, H, maxTime) {
        let bx = ox;
        let by = oy;
        let vx = vx0;
        let vy = vy0;
        let bouncesLeft = bouncesLeft0;
        let life = life0;
        let immune = immune0;
        let elapsed = 0;
        const steps = Math.ceil(maxTime / SUB_DT);
        const samples = [];
        const body = { x: 0, y: 0 };
        const outN = { nx: 0, ny: 0 };

        for (let s = 1; s <= steps; s++) {
          const prevX = bx;
          const prevY = by;
          bx += vx * SUB_DT;
          by += vy * SUB_DT;
          elapsed += SUB_DT;
          life += SUB_DT;
          immune = Math.max(0, immune - SUB_DT);
          if (life >= bulletLifetime) break;

          let hitEdge = false;
          if (bx < bulletRadius) { bx = bulletRadius; vx = Math.abs(vx); hitEdge = true; }
          else if (bx > W - bulletRadius) { bx = W - bulletRadius; vx = -Math.abs(vx); hitEdge = true; }
          if (by < bulletRadius) { by = bulletRadius; vy = Math.abs(vy); hitEdge = true; }
          else if (by > H - bulletRadius) { by = H - bulletRadius; vy = -Math.abs(vy); hitEdge = true; }

          if (hitEdge) {
            if (bouncesLeft <= 0) break;
            if (immune <= 0) { bouncesLeft -= 1; immune = bounceImmune; }
          } else {
            let hr = findWallRect(wi, bx, by, bulletRadius);
            if (!hr && barrierActive && cz && borderRects &&
                prevX >= cz.x && prevX <= cz.x + cz.w &&
                prevY >= cz.y && prevY <= cz.y + cz.h) {
              for (let i = 0; i < 4; i++) {
                const br = borderRects[i];
                if (!circleRectHit(bx, by, bulletRadius, br)) continue;
                const outward = (br.side === 'left' && vx < 0) ||
                                (br.side === 'right' && vx > 0) ||
                                (br.side === 'top' && vy < 0) ||
                                (br.side === 'bottom' && vy > 0);
                if (outward) { hr = br; break; }
              }
            }
            if (hr) {
              if (bouncesLeft <= 0) break;
              body.x = bx;
              body.y = by;
              pushOutOfRectInto(body, hr, bulletRadius, outN);
              bx = body.x;
              by = body.y;
              if (Math.abs(outN.nx) > Math.abs(outN.ny)) vx = -vx;
              else vy = -vy;
              if (immune <= 0) { bouncesLeft -= 1; immune = bounceImmune; }
            }
          }

          samples.push({ t: elapsed, x: bx, y: by });
        }
        return samples;
      }

      // 评估发射一发子弹的安全性与命中结果（包含移动后自身安全包络）
      function evaluateShot(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, enemies, cz, barrierActive, W, H, maxTime, targetId, targetVel) {
        let bx = mx;
        let by = my;
        let vx = Math.cos(angle) * bulletSpeed;
        let vy = Math.sin(angle) * bulletSpeed;
        let bouncesLeft = maxBounces;
        let bouncesUsed = 0;
        let life = 0;
        let immune = 0;
        let minSelfDistPostBounce = Infinity;
        let hitSelf = false;
        const steps = Math.ceil(maxTime / SUB_DT);
        const body = { x: 0, y: 0 };
        const outN = { nx: 0, ny: 0 };
        const predPos = { x: 0, y: 0 };

        for (let s = 1; s <= steps; s++) {
          const prevX = bx;
          const prevY = by;
          bx += vx * SUB_DT;
          by += vy * SUB_DT;
          life += SUB_DT;
          immune = Math.max(0, immune - SUB_DT);
          if (life >= bulletLifetime) break;

          let hitEdge = false;
          if (bx < bulletRadius) { bx = bulletRadius; vx = Math.abs(vx); hitEdge = true; }
          else if (bx > W - bulletRadius) { bx = W - bulletRadius; vx = -Math.abs(vx); hitEdge = true; }
          if (by < bulletRadius) { by = bulletRadius; vy = Math.abs(vy); hitEdge = true; }
          else if (by > H - bulletRadius) { by = H - bulletRadius; vy = -Math.abs(vy); hitEdge = true; }

          if (hitEdge) {
            if (bouncesLeft <= 0) break;
            if (immune <= 0) { bouncesLeft -= 1; bouncesUsed += 1; immune = bounceImmune; }
          } else {
            let hr = findWallRect(wi, bx, by, bulletRadius);
            if (!hr && barrierActive && cz && borderRects &&
                prevX >= cz.x && prevX <= cz.x + cz.w &&
                prevY >= cz.y && prevY <= cz.y + cz.h) {
              for (let i = 0; i < 4; i++) {
                const br = borderRects[i];
                if (!circleRectHit(bx, by, bulletRadius, br)) continue;
                const outward = (br.side === 'left' && vx < 0) ||
                                (br.side === 'right' && vx > 0) ||
                                (br.side === 'top' && vy < 0) ||
                                (br.side === 'bottom' && vy > 0);
                if (outward) { hr = br; break; }
              }
            }
            if (hr) {
              if (bouncesLeft <= 0) break;
              body.x = bx;
              body.y = by;
              pushOutOfRectInto(body, hr, bulletRadius, outN);
              bx = body.x;
              by = body.y;
              if (Math.abs(outN.nx) > Math.abs(outN.ny)) vx = -vx;
              else vy = -vy;
              if (immune <= 0) { bouncesLeft -= 1; bouncesUsed += 1; immune = bounceImmune; }
            }
          }

          // 检查静止与短期前进的自身安全包络
          const ds = dist(bx, by, selfPos.x, selfPos.y);
          if (ds <= hitRadius + 1.0) {
            hitSelf = true;
            break;
          }
          if (bouncesUsed > 0) {
            if (ds < minSelfDistPostBounce) minSelfDistPostBounce = ds;
            if (selfMoveVec && life <= 0.8) {
              const kk = Math.max(1, Math.min(36, Math.ceil(life / TICK_DT - 1e-9)));
              const st = Math.min(0.6, kk * TICK_DT);
              const ds2 = dist(bx, by, selfPos.x + selfMoveVec.vx * st, selfPos.y + selfMoveVec.vy * st);
              if (ds2 <= hitRadius + 2.5) {
                hitSelf = true;
                break;
              }
              if (ds2 < minSelfDistPostBounce) minSelfDistPostBounce = ds2;
            }
          }

          for (let e = 0; e < enemies.length; e++) {
            const en = enemies[e];
            if (dist(bx, by, en.x, en.y) <= hitRadius) {
              return {
                hitSelf: false,
                hitEnemyId: en.id,
                hitEnemyTime: life,
                hitEnemyBounces: bouncesUsed,
                isPrimary: en.id === targetId,
                isKill: en.hp === 1,
                minSelfDistPostBounce
              };
            }
            if (bouncesUsed > 0 && targetVel && en.id === targetId) {
              const spd = Math.hypot(targetVel.vx, targetVel.vy);
              if (spd >= 15) {
                predPos.x = en.x + targetVel.vx * life;
                predPos.y = en.y + targetVel.vy * life;
                resolveTankWalls(predPos, wi, W, H, tankRadius);
                if (dist(bx, by, predPos.x, predPos.y) <= hitRadius - 1.5) {
                  return {
                    hitSelf: false,
                    hitEnemyId: en.id,
                    hitEnemyTime: life,
                    hitEnemyBounces: bouncesUsed,
                    isPrimary: true,
                    isKill: en.hp === 1,
                    minSelfDistPostBounce
                  };
                }
              }
            }
          }
        }

        return {
          hitSelf,
          hitEnemyId: null,
          hitEnemyTime: Infinity,
          hitEnemyBounces: 0,
          isPrimary: false,
          isKill: false,
          minSelfDistPostBounce
        };
      }

      // 全路径零自伤校验（用于提前量预测命中验证）
      function isShotSafeFullPath(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, cz, barrierActive, W, H) {
        let bx = mx;
        let by = my;
        let vx = Math.cos(angle) * bulletSpeed;
        let vy = Math.sin(angle) * bulletSpeed;
        let bouncesLeft = maxBounces;
        let bouncesUsed = 0;
        let life = 0;
        let immune = 0;
        let minSelfPost = Infinity;
        const steps = Math.ceil(1.6 / SUB_DT);
        const body = { x: 0, y: 0 };
        const outN = { nx: 0, ny: 0 };

        for (let s = 1; s <= steps; s++) {
          const prevX = bx;
          const prevY = by;
          bx += vx * SUB_DT;
          by += vy * SUB_DT;
          life += SUB_DT;
          immune = Math.max(0, immune - SUB_DT);
          if (life >= bulletLifetime) break;

          let hitEdge = false;
          if (bx < bulletRadius) { bx = bulletRadius; vx = Math.abs(vx); hitEdge = true; }
          else if (bx > W - bulletRadius) { bx = W - bulletRadius; vx = -Math.abs(vx); hitEdge = true; }
          if (by < bulletRadius) { by = bulletRadius; vy = Math.abs(vy); hitEdge = true; }
          else if (by > H - bulletRadius) { by = H - bulletRadius; vy = -Math.abs(vy); hitEdge = true; }

          if (hitEdge) {
            if (bouncesLeft <= 0) break;
            if (immune <= 0) { bouncesLeft -= 1; bouncesUsed += 1; immune = bounceImmune; }
          } else {
            let hr = findWallRect(wi, bx, by, bulletRadius);
            if (!hr && barrierActive && cz && borderRects &&
                prevX >= cz.x && prevX <= cz.x + cz.w &&
                prevY >= cz.y && prevY <= cz.y + cz.h) {
              for (let i = 0; i < 4; i++) {
                const br = borderRects[i];
                if (!circleRectHit(bx, by, bulletRadius, br)) continue;
                const outward = (br.side === 'left' && vx < 0) ||
                                (br.side === 'right' && vx > 0) ||
                                (br.side === 'top' && vy < 0) ||
                                (br.side === 'bottom' && vy > 0);
                if (outward) { hr = br; break; }
              }
            }
            if (hr) {
              if (bouncesLeft <= 0) break;
              body.x = bx;
              body.y = by;
              pushOutOfRectInto(body, hr, bulletRadius, outN);
              bx = body.x;
              by = body.y;
              if (Math.abs(outN.nx) > Math.abs(outN.ny)) vx = -vx;
              else vy = -vy;
              if (immune <= 0) { bouncesLeft -= 1; bouncesUsed += 1; immune = bounceImmune; }
            }
          }

          if (bouncesUsed > 0) {
            const d1 = dist(bx, by, selfPos.x, selfPos.y);
            if (d1 < minSelfPost) minSelfPost = d1;
            if (d1 <= hitRadius + 3) return false;
            if (selfMoveVec && life <= 0.8) {
              const kk = Math.max(1, Math.min(36, Math.ceil(life / TICK_DT - 1e-9)));
              const st = Math.min(0.6, kk * TICK_DT);
              const d2 = dist(bx, by, selfPos.x + selfMoveVec.vx * st, selfPos.y + selfMoveVec.vy * st);
              if (d2 < minSelfPost) minSelfPost = d2;
              if (d2 <= hitRadius + 3) return false;
            }
          }
        }
        return minSelfPost >= 26;
      }

      // 验证直射（含对移动目标的预测命中）
      function checkLeadHit(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, target, vel, cz, barrierActive, W, H, maxTime) {
        const res = evaluateShot(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, [target], cz, barrierActive, W, H, maxTime, target.id);
        if (res.hitSelf) return null;
        if (res.hitEnemyId === target.id && res.hitEnemyBounces === 0) {
          return { angle, time: res.hitEnemyTime, bounces: 0 };
        }
        if (!vel || Math.hypot(vel.vx, vel.vy) < 12) return null;

        let bx = mx;
        let by = my;
        let vx = Math.cos(angle) * bulletSpeed;
        let vy = Math.sin(angle) * bulletSpeed;
        let life = 0;
        const steps = Math.ceil(Math.min(maxTime, 1.3) / SUB_DT);

        for (let s = 1; s <= steps; s++) {
          const prevX = bx;
          const prevY = by;
          bx += vx * SUB_DT;
          by += vy * SUB_DT;
          life += SUB_DT;
          if (life >= bulletLifetime) break;

          if (bx < bulletRadius || bx > W - bulletRadius || by < bulletRadius || by > H - bulletRadius) break;
          if (findWallRect(wi, bx, by, bulletRadius)) break;
          if (barrierActive && cz && borderRects &&
              prevX >= cz.x && prevX <= cz.x + cz.w &&
              prevY >= cz.y && prevY <= cz.y + cz.h) {
            let blocked = false;
            for (let i = 0; i < 4; i++) {
              const br = borderRects[i];
              if (!circleRectHit(bx, by, bulletRadius, br)) continue;
              const outward = (br.side === 'left' && vx < 0) ||
                              (br.side === 'right' && vx > 0) ||
                              (br.side === 'top' && vy < 0) ||
                              (br.side === 'bottom' && vy > 0);
              if (outward) { blocked = true; break; }
            }
            if (blocked) break;
          }

          const pred = { x: target.x + vel.vx * life, y: target.y + vel.vy * life };
          resolveTankWalls(pred, wi, W, H, tankRadius);
          if (dist(bx, by, pred.x, pred.y) <= hitRadius - 1) {
            if (isShotSafeFullPath(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, cz, barrierActive, W, H)) {
              return { angle, time: life, bounces: 0 };
            }
            return null;
          }
        }
        return null;
      }

      // 镜像目标（含当前位置与提前量位置）生成 1 次精确墙面/边界反弹候选角
      function collectOneBounceAngles(mx, my, target, vel, W, H) {
        const angles = [];
        const pts = [{ x: target.x, y: target.y }];
        if (vel && Math.hypot(vel.vx, vel.vy) >= 15) {
          pts.push({
            x: clamp(target.x + vel.vx * 0.55, tankRadius, W - tankRadius),
            y: clamp(target.y + vel.vy * 0.55, tankRadius, H - tankRadius)
          });
        }
        const offset = bulletRadius;
        const rects = wi.rects;
        for (let p = 0; p < pts.length; p++) {
          const tx = pts[p].x;
          const ty = pts[p].y;
          angles.push(Math.atan2(ty - my, (2 * bulletRadius - tx) - mx));
          angles.push(Math.atan2(ty - my, (2 * (W - bulletRadius) - tx) - mx));
          angles.push(Math.atan2((2 * bulletRadius - ty) - my, tx - mx));
          angles.push(Math.atan2((2 * (H - bulletRadius) - ty) - my, tx - mx));
          for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            if (r.horiz) {
              if (ty < r.y1 && my < r.y1) angles.push(Math.atan2(2 * (r.y1 - offset) - ty - my, tx - mx));
              if (ty > r.y2 && my > r.y2) angles.push(Math.atan2(2 * (r.y2 + offset) - ty - my, tx - mx));
            } else {
              if (tx < r.x1 && mx < r.x1) angles.push(Math.atan2(ty - my, 2 * (r.x1 - offset) - tx - mx));
              if (tx > r.x2 && mx > r.x2) angles.push(Math.atan2(ty - my, 2 * (r.x2 + offset) - tx - mx));
            }
          }
        }
        return angles;
      }

      return {
        decide(state) {
          try {
            if (!state || !state.self || !state.self.alive || !state.arena || !Array.isArray(state.walls)) {
              return { moveAngle: null, aim: null, fire: false };
            }

            if (state.tick <= lastTick) resetInternalState();
            lastTick = state.tick;

            ensureGeometry(state);

            const W = state.arena.width;
            const H = state.arena.height;
            const self = state.self;
            const cfgNow = state.config || {};
            const tankSpeed = cfgNow.tankSpeed || 135;
            const bulletSpeed = cfgNow.bulletSpeed || 420;
            const maxBounces = Number.isFinite(cfgNow.bulletBounces) ? cfgNow.bulletBounces : 3;
            const sz = state.safeZone || { x: 0, y: 0, w: W, h: H };
            const cz = state.centerZone || { x: 408, y: 168, w: 144, h: 304 };
            const barrierActive = state.centerBarrierActive === true;
            const now = state.time;

            // 更新内部冷却、毒圈累计与对局进展（用于僵持判断）
            estFireCooldown = Math.max(0, estFireCooldown - TICK_DT);
            if (prevAmmo !== null && self.ammo < prevAmmo) estFireCooldown = fireCooldown;
            prevAmmo = self.ammo;

            const inSafeNow = zoneMargin(self.x, self.y, sz) >= 0;
            if (!inSafeNow) {
              estZoneTimer += TICK_DT;
              if (estZoneTimer >= zoneDmgInterval) estZoneTimer -= zoneDmgInterval;
            }

            let hpSig = 0;
            for (let i = 0; i < state.tanks.length; i++) {
              hpSig += state.tanks[i].hp * 31 + (state.tanks[i].alive ? 7 : 0);
            }
            if (prevHpSig === null || hpSig !== prevHpSig) {
              prevHpSig = hpSig;
              lastProgressTime = now;
            }

            // 卡顿检测
            if (prevSelfX !== null && prevTriedMove) {
              const moved = dist(self.x, self.y, prevSelfX, prevSelfY);
              if (moved < 0.45) stuckTicks += 1;
              else stuckTicks = Math.max(0, stuckTicks - 2);
            } else {
              stuckTicks = 0;
            }

            strafeFlipTimer -= TICK_DT;
            if (strafeFlipTimer <= 0) {
              strafeDir = -strafeDir;
              strafeFlipTimer = 1.3 + ((state.tick % 17) * 0.08);
            }

            // 更新敌方位置与平滑速度估计
            const enemies = [];
            const seenEnemyIds = new Set();
            for (let i = 0; i < state.tanks.length; i++) {
              const t = state.tanks[i];
              if (!t || !t.alive || t.id === self.id) continue;
              seenEnemyIds.add(t.id);
              const prev = enemyTracker.get(t.id);
              let vx = 0;
              let vy = 0;
              if (prev) {
                const rawVx = (t.x - prev.x) / TICK_DT;
                const rawVy = (t.y - prev.y) / TICK_DT;
                const spd = Math.hypot(rawVx, rawVy);
                const cap = tankSpeed * 1.05;
                const cvx = spd > cap ? (rawVx / spd) * cap : rawVx;
                const cvy = spd > cap ? (rawVy / spd) * cap : rawVy;
                vx = prev.vx * 0.65 + cvx * 0.35;
                vy = prev.vy * 0.65 + cvy * 0.35;
              }
              enemyTracker.set(t.id, { x: t.x, y: t.y, vx, vy });
              enemies.push(t);
            }
            for (const id of enemyTracker.keys()) {
              if (!seenEnemyIds.has(id)) enemyTracker.delete(id);
            }

            // 更新子弹年龄/免疫并前向推演
            const bullets = Array.isArray(state.bullets) ? state.bullets : [];
            const seenBulletIds = new Set();
            const simBullets = [];
            let minThreatTtiOverall = Infinity;

            for (let i = 0; i < bullets.length; i++) {
              const b = bullets[i];
              seenBulletIds.add(b.id);
              const meta = bulletTracker.get(b.id);
              let life = 0;
              let immune = 0;
              if (meta) {
                life = meta.life + TICK_DT;
                immune = Math.max(0, meta.immune - TICK_DT);
                if (Math.sign(b.vx) !== Math.sign(meta.vx) || Math.sign(b.vy) !== Math.sign(meta.vy)) {
                  immune = bounceImmune;
                }
              }
              bulletTracker.set(b.id, { life, immune, vx: b.vx, vy: b.vy });

              const samples = simulateBulletSamples(
                b.x, b.y, b.vx, b.vy, b.bouncesLeft, life, immune,
                cz, barrierActive, W, H, 1.25
              );
              let tti = Infinity;
              for (let k = 0; k < samples.length; k++) {
                const sp = samples[k];
                if (dist(sp.x, sp.y, self.x, self.y) <= hitRadius + 8) {
                  tti = sp.t;
                  break;
                }
              }
              if (tti < minThreatTtiOverall) minThreatTtiOverall = tti;
              simBullets.push({ b, samples, tti });
            }
            for (const id of bulletTracker.keys()) {
              if (!seenBulletIds.has(id)) bulletTracker.delete(id);
            }
            const urgent = minThreatTtiOverall <= 0.48;

            // 选定主目标
            let primaryTarget = null;
            let bestTargetScore = -Infinity;
            for (let i = 0; i < enemies.length; i++) {
              const en = enemies[i];
              const d = dist(self.x, self.y, en.x, en.y);
              const clear = hasClearLOS(self.x, self.y, en.x, en.y, wi.rects);
              let s = -d;
              if (en.hp === 1) s += 260;
              else if (en.hp === 2) s += 80;
              if (clear) s += 160;
              if (s > bestTargetScore) {
                bestTargetScore = s;
                primaryTarget = en;
              }
            }

            // 按所需移动时间动态计算提前进圈时机，并计算安全区中央有利地形导航
            const targetRect = getStageTargetRect(state.zoneStage, safeZones, cell);
            const finalZoneRect = getStageTargetRect(safeZones.length, safeZones, cell);
            const nextInset = insetRect(targetRect, 24);
            const dToNext = distToRect(self.x, self.y, nextInset);
            const tNeedToNext = dToNext / tankSpeed;
            const needPreRotate = inSafeNow && state.zonePhase === 'wait' &&
              typeof state.nextShrinkIn === 'number' && dToNext > 2 &&
              state.nextShrinkIn <= tNeedToNext + 3.0;
            const needShrinkRotate = inSafeNow && state.zonePhase === 'shrink' &&
              !insideRect(self.x, self.y, targetRect, 22);
            const needRotateNow = !inSafeNow || needPreRotate || needShrinkRotate;

            let navPoint = null;
            let centerNav = null;
            if (needRotateNow) {
              const navRect = inSafeNow ? targetRect : sz;
              const pad = Math.min(26, navRect.w * 0.15, navRect.h * 0.15);
              const gx1 = clamp(Math.floor((navRect.x + pad) / cell), 0, cols - 1);
              const gx2 = clamp(Math.floor((navRect.x + navRect.w - pad) / cell), 0, cols - 1);
              const gy1 = clamp(Math.floor((navRect.y + pad) / cell), 0, rows - 1);
              const gy2 = clamp(Math.floor((navRect.y + navRect.h - pad) / cell), 0, rows - 1);
              navPoint = bfsNextStep(
                self.x, self.y,
                (cx, cy) => cx >= gx1 && cx <= gx2 && cy >= gy1 && cy <= gy2,
                navAdj, cols, rows, cell
              ) || nearestPointInRect(self.x, self.y, navRect, pad);
            } else if (!insideRect(self.x, self.y, finalZoneRect, 18)) {
              const pad = 24;
              const gx1 = clamp(Math.floor((finalZoneRect.x + pad) / cell), 0, cols - 1);
              const gx2 = clamp(Math.floor((finalZoneRect.x + finalZoneRect.w - pad) / cell), 0, cols - 1);
              const gy1 = clamp(Math.floor((finalZoneRect.y + pad) / cell), 0, rows - 1);
              const gy2 = clamp(Math.floor((finalZoneRect.y + finalZoneRect.h - pad) / cell), 0, rows - 1);
              centerNav = bfsNextStep(
                self.x, self.y,
                (cx, cy) => cx >= gx1 && cx <= gx2 && cy >= gy1 && cy <= gy2,
                navAdj, cols, rows, cell
              ) || nearestPointInRect(self.x, self.y, finalZoneRect, pad);
            }
            const navOutsideSafe = Boolean(navPoint && zoneMargin(navPoint.x, navPoint.y, sz) < 0);

            // 理想交战距离
            let desiredMin = 220;
            let desiredMax = 400;
            if (self.hp === 1) {
              desiredMin = 300;
              desiredMax = 450;
            } else if (primaryTarget && primaryTarget.hp === 1 && self.hp >= 2) {
              desiredMin = 175;
              desiredMax = 295;
            } else if (self.ammo <= 1) {
              desiredMin = 270;
              desiredMax = 430;
            }

            // 32 方向移动评分 + 原地静止
            const urgentZone = !inSafeNow ? (1.0 + (estZoneTimer / zoneDmgInterval) * 2.2) : 0;
            const checkSteps = 96; // 96 * 1/120s = 0.8s
            const evalCandidates = MOVE_DIRS.concat([null]);
            const candResults = [];

            for (let c = 0; c < evalCandidates.length; c++) {
              const ang = evalCandidates[c];
              const vx = ang === null ? 0 : Math.cos(ang) * tankSpeed;
              const vy = ang === null ? 0 : Math.sin(ang) * tankSpeed;

              // 模拟未来 0.8s 自身轨迹（复用预分配 TypedArray，避免每帧分配对象）
              const simPos = { x: self.x, y: self.y };
              for (let s = 0; s < checkSteps; s++) {
                simPos.x += vx * SUB_DT;
                simPos.y += vy * SUB_DT;
                if (s % 4 === 0 || s < 16) resolveTankWalls(simPos, wi, W, H, tankRadius);
                stepPosX[s] = simPos.x;
                stepPosY[s] = simPos.y;
              }

              let score = 0;
              if (ang !== null && dist(stepPosX[1], stepPosY[1], self.x, self.y) < 0.7) {
                score -= 50;
              }

              // 1. 子弹最小距离（含己方子弹）
              let minD = Infinity;
              let bulletPenalty = 0;
              for (let i = 0; i < simBullets.length; i++) {
                const samples = simBullets[i].samples;
                const bOwner = simBullets[i].b.ownerId;
                let closest = Infinity;
                let closestT = Infinity;
                const lim = Math.min(samples.length, checkSteps);
                for (let s = 0; s < lim; s++) {
                  const sp = samples[s];
                  const d = dist(sp.x, sp.y, stepPosX[s], stepPosY[s]);
                  if (d < closest) { closest = d; closestT = sp.t; }
                  if (d < hitRadius + 1.5) break;
                }
                if (closest < minD) minD = closest;
                if (closest < hitRadius + 2.5) {
                  bulletPenalty += 12000 / (closestT + 0.08);
                } else if (closest < hitRadius + 15) {
                  const factor = (hitRadius + 15 - closest) / 15;
                  bulletPenalty += (1800 * factor) / (closestT + 0.14);
                } else if (closest < hitRadius + 26 && bOwner !== self.id) {
                  const factor = (hitRadius + 26 - closest) / 11;
                  bulletPenalty += (180 * factor) / (closestT + 0.25);
                }
              }
              score -= bulletPenalty;

              const probeX = stepPosX[29], probeY = stepPosY[29]; // ~0.25s
              const farX = stepPosX[71], farY = stepPosY[71]; // ~0.60s

              // 2. 安全区回归（当 BFS 绕行点在圈外时优先跟随绕行路径，防止死胡同边缘来回震荡）
              if (!inSafeNow) {
                const targetPt = navPoint || nearestPointInRect(self.x, self.y, sz, 26);
                const dBefore = dist(self.x, self.y, targetPt.x, targetPt.y);
                const dAfter = dist(probeX, probeY, targetPt.x, targetPt.y);
                score += (dBefore - dAfter) * (14 * urgentZone);
                if (!navOutsideSafe && zoneMargin(probeX, probeY, sz) >= 10) score += 260 * urgentZone;
              } else if (needRotateNow && navPoint) {
                const dBefore = dist(self.x, self.y, navPoint.x, navPoint.y);
                const dAfter = dist(probeX, probeY, navPoint.x, navPoint.y);
                score += (dBefore - dAfter) * (needShrinkRotate ? 12 : 7.5);
              } else if (zoneMargin(probeX, probeY, sz) < 18 && !navOutsideSafe) {
                score -= 220;
              }

              // 3. 优先占据安全区中央有利地形（高通达度 + 提前占领终局核心区）
              if (inSafeNow && !needRotateNow) {
                if (centerNav) {
                  const dBefore = dist(self.x, self.y, centerNav.x, centerNav.y);
                  const dAfter = dist(probeX, probeY, centerNav.x, centerNav.y);
                  score += (dBefore - dAfter) * 3.8;
                }
                if (insideRect(probeX, probeY, finalZoneRect, 12)) {
                  score += 22;
                }
              }

              // 4. 墙距与可逃逸通道数（防止钻进 1 出口口袋）
              const wDist = clearanceAt(wi, probeX, probeY);
              if (wDist < 24) score -= (24 - wDist) * 4.0;
              const esc = escapeCount(wi, farX, farY, sz, tankSpeed, W, H, tankRadius);
              if (esc <= 0) score -= 160;
              else if (esc === 1) score -= 105;
              else if (esc === 2) score -= 24;
              else score += Math.min(18, (esc - 2) * 4.5);

              // 5. 交战距离、掩体与周期性侧移
              if (primaryTarget) {
                const dEn = dist(probeX, probeY, primaryTarget.x, primaryTarget.y);
                if (dEn < 46) score -= (46 - dEn) * 8;
                else if (dEn < desiredMin) score -= (desiredMin - dEn) * 0.7;
                else if (dEn > desiredMax) score -= (dEn - desiredMax) * 0.55;

                const enLOS = hasClearLOS(primaryTarget.x, primaryTarget.y, probeX, probeY, wi.rects);
                if (self.ammo <= 1 || (self.hp === 1 && minThreatTtiOverall < 1.2)) {
                  if (!enLOS) score += 45;
                } else {
                  if (enLOS) score += 20;
                }

                if (ang !== null) {
                  const toEn = Math.atan2(primaryTarget.y - self.y, primaryTarget.x - self.x);
                  const strafeAngle = toEn + strafeDir * (Math.PI / 2);
                  score += Math.cos(ang - strafeAngle) * (self.ammo <= 1 ? 34 : 24);
                }
              }

              // 多人混战防夹击
              if (enemies.length >= 2) {
                for (let e = 0; e < enemies.length; e++) {
                  const dOther = dist(probeX, probeY, enemies[e].x, enemies[e].y);
                  if (dOther < 90) score -= (90 - dOther) * 2.2;
                }
              }

              // 6. 动量防抖 & 卡顿脱困
              if (ang !== null && lastMoveAngle !== null && stuckTicks < 6) {
                const diff = Math.abs(angleDiff(ang, lastMoveAngle));
                if (diff < 0.7) score += (0.7 - diff) * 18;
              }
              if (stuckTicks >= 6 && ang !== null && lastMoveAngle !== null) {
                const escapeDiff = Math.abs(angleDiff(ang, lastMoveAngle));
                if (escapeDiff > 1.1 && escapeDiff < 2.2) score += 95;
              }

              candResults.push({ ang, score, minD });
            }

            // 紧急来弹两段式决策：优先过滤出 >=25px 安全方向，否则按最大净距兜底
            let bestMoveAngle = null;
            if (urgent) {
              const safeCands = candResults.filter(r => r.minD >= 25);
              if (safeCands.length > 0) {
                safeCands.sort((a, b) => b.score - a.score);
                bestMoveAngle = safeCands[0].ang;
              } else {
                candResults.sort((a, b) => (b.minD - a.minD) || (b.score - a.score));
                bestMoveAngle = candResults[0].ang;
              }
            } else {
              candResults.sort((a, b) => b.score - a.score);
              bestMoveAngle = candResults[0].ang;
            }

            // 计算移动后的预测车体位置（与引擎先移后射顺序严格一致）
            const postSelf = { x: self.x, y: self.y };
            let selfMoveVec = { vx: 0, vy: 0 };
            if (bestMoveAngle !== null) {
              selfMoveVec = { vx: Math.cos(bestMoveAngle) * tankSpeed, vy: Math.sin(bestMoveAngle) * tankSpeed };
              postSelf.x += selfMoveVec.vx * TICK_DT;
              postSelf.y += selfMoveVec.vy * TICK_DT;
              resolveTankWalls(postSelf, wi, W, H, tankRadius);
            }

            // 己方在飞弹未来 0.8s 危险门控（进入计划轨迹 25px 内则停火）
            let ownBulletDanger = false;
            for (let i = 0; i < simBullets.length && !ownBulletDanger; i++) {
              if (simBullets[i].b.ownerId !== self.id) continue;
              const samples = simBullets[i].samples;
              for (let s = 0; s < samples.length; s++) {
                const sp = samples[s];
                if (sp.t > 0.8) break;
                const kk = Math.max(1, Math.min(36, Math.ceil(sp.t / TICK_DT - 1e-9)));
                const st = Math.min(0.6, kk * TICK_DT);
                const sx = postSelf.x + selfMoveVec.vx * st;
                const sy = postSelf.y + selfMoveVec.vy * st;
                if (dist(sp.x, sp.y, sx, sy) <= 25) {
                  ownBulletDanger = true;
                  break;
                }
              }
            }

            // 残血保护门控
            const hpOneBlocked = self.hp === 1 && (zoneMargin(postSelf.x, postSelf.y, sz) < 0 || minThreatTtiOverall <= 0.12);

            // 射击求解器（直射提前量 -> 墙面镜像 1 次反弹 -> 节流 2 次反弹扫射）
            let aim = primaryTarget
              ? Math.atan2(primaryTarget.y - postSelf.y, primaryTarget.x - postSelf.x)
              : (bestMoveAngle !== null ? bestMoveAngle : self.angle);
            let fire = false;

            const hasKillTarget = enemies.some(e => e.hp === 1);
            const canFire = self.ammo > 0 && estFireCooldown <= 0.01 &&
              (self.ammo > 1 || hasKillTarget) && !ownBulletDanger && !hpOneBlocked;

            if (canFire && primaryTarget) {
              const postClearance = clearanceAt(wi, postSelf.x, postSelf.y);
              const blockedByBarrier = barrierActive &&
                insideRect(postSelf.x, postSelf.y, cz, 0) &&
                !insideRect(primaryTarget.x, primaryTarget.y, cz, 0);

              if (!blockedByBarrier) {
                let bestShot = null;

                // 第一级：直射提前量（0 次反弹）
                const targetsToCheck = [primaryTarget];
                for (let i = 0; i < enemies.length; i++) {
                  if (enemies[i].id !== primaryTarget.id) targetsToCheck.push(enemies[i]);
                }

                for (let ti = 0; ti < targetsToCheck.length; ti++) {
                  const en = targetsToCheck[ti];
                  const enVel = enemyTracker.get(en.id) || { vx: 0, vy: 0 };
                  const dEn = dist(postSelf.x, postSelf.y, en.x, en.y);
                  const flightT = dEn / bulletSpeed;
                  const leadFactors = [0, 0.35, 0.65, 0.9, 1.1];

                  for (let lf = 0; lf < leadFactors.length; lf++) {
                    const k = leadFactors[lf];
                    const predX = clamp(en.x + enVel.vx * flightT * k, tankRadius, W - tankRadius);
                    const predY = clamp(en.y + enVel.vy * flightT * k, tankRadius, H - tankRadius);
                    const ang = Math.atan2(predY - postSelf.y, predX - postSelf.x);
                    const mx = postSelf.x + Math.cos(ang) * muzzleOffset;
                    const my = postSelf.y + Math.sin(ang) * muzzleOffset;
                    if (mx < bulletRadius || mx > W - bulletRadius || my < bulletRadius || my > H - bulletRadius) continue;
                    if (findWallRect(wi, mx, my, bulletRadius)) continue;

                    const hit = checkLeadHit(
                      mx, my, ang, bulletSpeed, maxBounces,
                      postSelf, selfMoveVec, en, enVel,
                      cz, barrierActive, W, H, 1.35
                    );
                    if (hit) {
                      const bonus = en.id === primaryTarget.id ? 0 : 0.15;
                      const scoreT = hit.time + bonus + (k === 0 ? 0 : 0.04);
                      if (!bestShot || scoreT < bestShot.scoreT) {
                        bestShot = { angle: ang, time: hit.time, bounces: 0, scoreT };
                      }
                    }
                  }
                  if (bestShot && bestShot.bounces === 0 && en.id === primaryTarget.id) break;
                }

                // 第二级：镜像 1 次精确反弹（含移动提前量，直射不可用且距墙安全时）
                const primaryVel = enemyTracker.get(primaryTarget.id) || { vx: 0, vy: 0 };
                if (!bestShot && self.ammo >= 2 && postClearance >= 24 && minThreatTtiOverall > 0.45) {
                  const bankAngles = collectOneBounceAngles(postSelf.x, postSelf.y, primaryTarget, primaryVel, W, H);
                  for (let bi = 0; bi < bankAngles.length; bi++) {
                    const ang = bankAngles[bi];
                    const mx = postSelf.x + Math.cos(ang) * muzzleOffset;
                    const my = postSelf.y + Math.sin(ang) * muzzleOffset;
                    if (mx < bulletRadius || mx > W - bulletRadius || my < bulletRadius || my > H - bulletRadius) continue;
                    if (findWallRect(wi, mx, my, bulletRadius)) continue;

                    const res = evaluateShot(
                      mx, my, ang, bulletSpeed, maxBounces,
                      postSelf, selfMoveVec, enemies, cz, barrierActive, W, H, 1.35, primaryTarget.id, primaryVel
                    );
                    if (!res.hitSelf &&
                        res.hitEnemyId !== null &&
                        res.hitEnemyBounces === 1 &&
                        res.hitEnemyTime <= 1.35 &&
                        res.minSelfDistPostBounce >= 28) {
                      const scoreT = res.hitEnemyTime + (res.isKill ? 0.1 : res.isPrimary ? 0.35 : 0.55);
                      if (!bestShot || scoreT < bestShot.scoreT) {
                        bestShot = { angle: ang, time: res.hitEnemyTime, bounces: 1, scoreT };
                      }
                    }
                  }
                }

                // 第三级：节流 36 角反弹扫射（无直射与镜像解时补充，捕捉复杂角反射）
                if (!bestShot && self.ammo >= 2 && postClearance >= 28 &&
                    minThreatTtiOverall > 0.6 && (state.tick - lastBankSweepTick >= 6)) {
                  lastBankSweepTick = state.tick;
                  const maxB = hasKillTarget ? 2 : 1;
                  const sweepTime = hasKillTarget ? 1.35 : 1.1;
                  for (let k = 0; k < 36; k++) {
                    const ang = (k / 36) * TAU - Math.PI;
                    const mx = postSelf.x + Math.cos(ang) * muzzleOffset;
                    const my = postSelf.y + Math.sin(ang) * muzzleOffset;
                    if (mx < bulletRadius || mx > W - bulletRadius || my < bulletRadius || my > H - bulletRadius) continue;
                    if (findWallRect(wi, mx, my, bulletRadius)) continue;

                    const res = evaluateShot(
                      mx, my, ang, bulletSpeed, maxBounces,
                      postSelf, selfMoveVec, enemies, cz, barrierActive, W, H, sweepTime, primaryTarget.id, primaryVel
                    );
                    if (!res.hitSelf &&
                        res.hitEnemyId !== null &&
                        res.hitEnemyBounces >= 1 &&
                        res.hitEnemyBounces <= maxB &&
                        res.minSelfDistPostBounce >= 30) {
                      const scoreT = res.hitEnemyTime + (res.isKill ? 0.25 : 0.7);
                      if (!bestShot || scoreT < bestShot.scoreT) {
                        bestShot = { angle: ang, time: res.hitEnemyTime, bounces: res.hitEnemyBounces, scoreT };
                      }
                    }
                  }
                }

                if (bestShot) {
                  aim = bestShot.angle;
                  fire = true;
                }
              }
            }

            prevSelfX = self.x;
            prevSelfY = self.y;
            prevTriedMove = bestMoveAngle !== null;
            lastMoveAngle = bestMoveAngle;

            return { moveAngle: bestMoveAngle, aim, fire };
          } catch (_err) {
            return { moveAngle: null, aim: null, fire: false };
          }
        }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
