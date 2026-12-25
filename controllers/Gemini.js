(function (root) {
  'use strict';
  const TA = root.TankArena;
  if (!TA || typeof TA.registerController !== 'function') return;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const normAngle = a => {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
  };
  const angleDiff = (a, b) => Math.abs(normAngle(a - b));
  const dist = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);

  // 基础几何与引擎常量兜底（与 src/config.js 及 src/engine.js 严格一致）
  const DEFAULT_CELL = 80;
  const DEFAULT_COLS = 12;
  const DEFAULT_ROWS = 8;
  const DEFAULT_WALL_THICK = 11;
  const DEFAULT_BORDER_THICK = 6;
  const DEFAULT_TANK_RADIUS = 15;
  const DEFAULT_BULLET_RADIUS = 4;
  const DEFAULT_FIRE_COOLDOWN = 0.28;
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

  // 24 个 360° 均匀采样移动方向（每 15°）
  const MOVE_DIRS = [];
  for (let i = 0; i < 24; i++) {
    MOVE_DIRS.push((i / 24) * Math.PI * 2 - Math.PI);
  }

  function buildWallRects(walls, wallThick) {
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
    return rects;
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

  function pushOutOfRect(body, rect, r) {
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
      if (m === dl) { body.x = rect.x1 - r - 0.5; return { nx: -1, ny: 0 }; }
      if (m === dr) { body.x = rect.x2 + r + 0.5; return { nx: 1, ny: 0 }; }
      if (m === dt) { body.y = rect.y1 - r - 0.5; return { nx: 0, ny: -1 }; }
      body.y = rect.y2 + r + 0.5;
      return { nx: 0, ny: 1 };
    }
    const ux = dx / d;
    const uy = dy / d;
    body.x = nx + ux * (r + 0.5);
    body.y = ny + uy * (r + 0.5);
    return { nx: ux, ny: uy };
  }

  function resolveTankWalls(body, wallRects, W, H, r) {
    body.x = clamp(body.x, r, W - r);
    body.y = clamp(body.y, r, H - r);
    for (let k = 0; k < 3; k++) {
      let pushed = false;
      for (let i = 0; i < wallRects.length; i++) {
        const rect = wallRects[i];
        if (circleRectHit(body.x, body.y, r, rect)) {
          pushOutOfRect(body, rect, r);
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

  function nearestPointInRect(x, y, rect, pad) {
    const p = pad || 0;
    const x1 = rect.x + p;
    const x2 = rect.x + rect.w - p;
    const y1 = rect.y + p;
    const y2 = rect.y + rect.h - p;
    const loX = x1 <= x2 ? x1 : rect.x + rect.w / 2;
    const hiX = x1 <= x2 ? x2 : rect.x + rect.w / 2;
    const loY = y1 <= y2 ? y1 : rect.y + rect.h / 2;
    const hiY = y1 <= y2 ? y2 : rect.y + rect.h / 2;
    return { x: clamp(x, loX, hiX), y: clamp(y, loY, hiY) };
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

  function minDistToWalls(x, y, wallRects) {
    let best = Infinity;
    for (let i = 0; i < wallRects.length; i++) {
      const r = wallRects[i];
      const nx = clamp(x, r.x1, r.x2);
      const ny = clamp(y, r.y1, r.y2);
      const d = Math.hypot(x - nx, y - ny);
      if (d < best) best = d;
    }
    return best;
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
    color: '#4f8cff',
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

      // 静态几何缓存（仅从 state 构建，不修改 state）
      let cachedWallsRefLen = -1;
      let wallRects = null;
      let borderRects = null;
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
      const enemyTracker = new Map();
      const bulletTracker = new Map();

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
        enemyTracker.clear();
        bulletTracker.clear();
      }

      function ensureGeometry(state) {
        if (!wallRects || state.walls.length !== cachedWallsRefLen) {
          cachedWallsRefLen = state.walls.length;
          wallRects = buildWallRects(state.walls, wallThick);
          navAdj = buildNavAdj(wallRects, cols, rows, cell);
        }
        if (!borderRects && state.centerZone) {
          borderRects = buildCenterBorderRects(state.centerZone, borderThick);
        }
      }

      // 与 src/engine.js 完全同构的子弹推演
      function simulateBullet(ox, oy, vx0, vy0, bouncesLeft0, life0, immune0, cz, barrierActive, W, H, maxTime, recordSamples) {
        let bx = ox;
        let by = oy;
        let vx = vx0;
        let vy = vy0;
        let bouncesLeft = bouncesLeft0;
        let life = life0;
        let immune = immune0;
        let elapsed = 0;
        let bouncesUsed = 0;
        const samples = recordSamples ? [] : null;
        const steps = Math.ceil(maxTime / SUB_DT);

        for (let s = 1; s <= steps; s++) {
          const prevX = bx;
          const prevY = by;
          bx += vx * SUB_DT;
          by += vy * SUB_DT;
          elapsed += SUB_DT;
          life += SUB_DT;
          immune = Math.max(0, immune - SUB_DT);

          if (life >= bulletLifetime) break;

          // 1. 场地边界反弹
          let hitEdge = false;
          if (bx < bulletRadius) { bx = bulletRadius; vx = Math.abs(vx); hitEdge = true; }
          else if (bx > W - bulletRadius) { bx = W - bulletRadius; vx = -Math.abs(vx); hitEdge = true; }
          if (by < bulletRadius) { by = bulletRadius; vy = Math.abs(vy); hitEdge = true; }
          else if (by > H - bulletRadius) { by = H - bulletRadius; vy = -Math.abs(vy); hitEdge = true; }

          if (hitEdge) {
            if (bouncesLeft <= 0) break;
            if (immune <= 0) {
              bouncesLeft -= 1;
              bouncesUsed += 1;
              immune = bounceImmune;
            }
          } else {
            // 2. 墙体与单向虚空屏障反弹
            let hitRect = null;
            for (let i = 0; i < wallRects.length; i++) {
              if (circleRectHit(bx, by, bulletRadius, wallRects[i])) {
                hitRect = wallRects[i];
                break;
              }
            }
            if (!hitRect && barrierActive && cz && borderRects &&
                prevX >= cz.x && prevX <= cz.x + cz.w &&
                prevY >= cz.y && prevY <= cz.y + cz.h) {
              for (let i = 0; i < 4; i++) {
                const br = borderRects[i];
                if (!circleRectHit(bx, by, bulletRadius, br)) continue;
                const outward = (br.side === 'left' && vx < 0) ||
                                (br.side === 'right' && vx > 0) ||
                                (br.side === 'top' && vy < 0) ||
                                (br.side === 'bottom' && vy > 0);
                if (outward) { hitRect = br; break; }
              }
            }
            if (hitRect) {
              if (bouncesLeft <= 0) break;
              const tmp = { x: bx, y: by };
              const n = pushOutOfRect(tmp, hitRect, bulletRadius);
              bx = tmp.x;
              by = tmp.y;
              if (Math.abs(n.nx) > Math.abs(n.ny)) vx = -vx;
              else vy = -vy;
              if (immune <= 0) {
                bouncesLeft -= 1;
                bouncesUsed += 1;
                immune = bounceImmune;
              }
            }
          }

          if (recordSamples) {
            samples.push({ t: elapsed, x: bx, y: by, vx, vy, bouncesUsed });
          }
        }
        return samples;
      }

      // 评估发射一发子弹的安全性与命中结果
      function evaluateShot(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, enemies, cz, barrierActive, W, H, maxTime, targetId) {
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
        let hitEnemyId = null;
        let hitEnemyTime = Infinity;
        let hitEnemyBounces = 0;

        // 额外模拟一个跟随 moveAngle 短暂前进的自身安全点，防止刚开枪就撞上反弹弹
        let sx2 = selfPos.x;
        let sy2 = selfPos.y;
        const steps = Math.ceil(maxTime / SUB_DT);

        for (let s = 1; s <= steps; s++) {
          const prevX = bx;
          const prevY = by;
          bx += vx * SUB_DT;
          by += vy * SUB_DT;
          life += SUB_DT;
          immune = Math.max(0, immune - SUB_DT);

          if (s <= 48 && selfMoveVec) {
            sx2 += selfMoveVec.vx * SUB_DT;
            sy2 += selfMoveVec.vy * SUB_DT;
          }

          if (life >= bulletLifetime) break;

          // 边界碰撞
          let hitEdge = false;
          if (bx < bulletRadius) { bx = bulletRadius; vx = Math.abs(vx); hitEdge = true; }
          else if (bx > W - bulletRadius) { bx = W - bulletRadius; vx = -Math.abs(vx); hitEdge = true; }
          if (by < bulletRadius) { by = bulletRadius; vy = Math.abs(vy); hitEdge = true; }
          else if (by > H - bulletRadius) { by = H - bulletRadius; vy = -Math.abs(vy); hitEdge = true; }

          if (hitEdge) {
            if (bouncesLeft <= 0) break;
            if (immune <= 0) {
              bouncesLeft -= 1;
              bouncesUsed += 1;
              immune = bounceImmune;
            }
          } else {
            let hitRect = null;
            for (let i = 0; i < wallRects.length; i++) {
              if (circleRectHit(bx, by, bulletRadius, wallRects[i])) {
                hitRect = wallRects[i];
                break;
              }
            }
            if (!hitRect && barrierActive && cz && borderRects &&
                prevX >= cz.x && prevX <= cz.x + cz.w &&
                prevY >= cz.y && prevY <= cz.y + cz.h) {
              for (let i = 0; i < 4; i++) {
                const br = borderRects[i];
                if (!circleRectHit(bx, by, bulletRadius, br)) continue;
                const outward = (br.side === 'left' && vx < 0) ||
                                (br.side === 'right' && vx > 0) ||
                                (br.side === 'top' && vy < 0) ||
                                (br.side === 'bottom' && vy > 0);
                if (outward) { hitRect = br; break; }
              }
            }
            if (hitRect) {
              if (bouncesLeft <= 0) break;
              const tmp = { x: bx, y: by };
              const n = pushOutOfRect(tmp, hitRect, bulletRadius);
              bx = tmp.x;
              by = tmp.y;
              if (Math.abs(n.nx) > Math.abs(n.ny)) vx = -vx;
              else vy = -vy;
              if (immune <= 0) {
                bouncesLeft -= 1;
                bouncesUsed += 1;
                immune = bounceImmune;
              }
            }
          }

          // 检查自身是否被击中或极近擦过
          const ds = dist(bx, by, selfPos.x, selfPos.y);
          if (ds <= hitRadius + 1.0) {
            hitSelf = true;
            break;
          }
          if (bouncesUsed > 0) {
            if (ds < minSelfDistPostBounce) minSelfDistPostBounce = ds;
            if (s <= 48 && selfMoveVec) {
              const ds2 = dist(bx, by, sx2, sy2);
              if (ds2 <= hitRadius + 2.0) {
                hitSelf = true;
                break;
              }
              if (ds2 < minSelfDistPostBounce) minSelfDistPostBounce = ds2;
            }
          }

          // 检查是否命中任一存活敌人（按静态或线性预测位置）
          for (let e = 0; e < enemies.length; e++) {
            const en = enemies[e];
            const dNow = dist(bx, by, en.x, en.y);
            if (dNow <= hitRadius) {
              hitEnemyId = en.id;
              hitEnemyTime = life;
              hitEnemyBounces = bouncesUsed;
              // 不立即 break：仍需检查命中后不存在（因为引擎命中即销毁）
              return {
                hitSelf: false,
                hitEnemyId,
                hitEnemyTime,
                hitEnemyBounces,
                isPrimary: en.id === targetId,
                minSelfDistPostBounce
              };
            }
          }
        }

        return {
          hitSelf,
          hitEnemyId,
          hitEnemyTime,
          hitEnemyBounces,
          isPrimary: false,
          minSelfDistPostBounce
        };
      }

      // 纯几何检查：带完整自伤检查的预测点命中（只检查自身在全部 4 段路径内绝不被误伤）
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
        let sx2 = selfPos.x;
        let sy2 = selfPos.y;
        const steps = Math.ceil(1.6 / SUB_DT);

        for (let s = 1; s <= steps; s++) {
          const prevX = bx;
          const prevY = by;
          bx += vx * SUB_DT;
          by += vy * SUB_DT;
          life += SUB_DT;
          immune = Math.max(0, immune - SUB_DT);
          if (s <= 48 && selfMoveVec) {
            sx2 += selfMoveVec.vx * SUB_DT;
            sy2 += selfMoveVec.vy * SUB_DT;
          }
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
            let hitRect = null;
            for (let i = 0; i < wallRects.length; i++) {
              if (circleRectHit(bx, by, bulletRadius, wallRects[i])) { hitRect = wallRects[i]; break; }
            }
            if (!hitRect && barrierActive && cz && borderRects &&
                prevX >= cz.x && prevX <= cz.x + cz.w &&
                prevY >= cz.y && prevY <= cz.y + cz.h) {
              for (let i = 0; i < 4; i++) {
                const br = borderRects[i];
                if (!circleRectHit(bx, by, bulletRadius, br)) continue;
                const outward = (br.side === 'left' && vx < 0) ||
                                (br.side === 'right' && vx > 0) ||
                                (br.side === 'top' && vy < 0) ||
                                (br.side === 'bottom' && vy > 0);
                if (outward) { hitRect = br; break; }
              }
            }
            if (hitRect) {
              if (bouncesLeft <= 0) break;
              const tmp = { x: bx, y: by };
              const n = pushOutOfRect(tmp, hitRect, bulletRadius);
              bx = tmp.x; by = tmp.y;
              if (Math.abs(n.nx) > Math.abs(n.ny)) vx = -vx;
              else vy = -vy;
              if (immune <= 0) { bouncesLeft -= 1; bouncesUsed += 1; immune = bounceImmune; }
            }
          }

          if (bouncesUsed > 0) {
            const d1 = dist(bx, by, selfPos.x, selfPos.y);
            if (d1 < minSelfPost) minSelfPost = d1;
            if (d1 <= hitRadius + 3) return false;
            if (s <= 48 && selfMoveVec) {
              const d2 = dist(bx, by, sx2, sy2);
              if (d2 < minSelfPost) minSelfPost = d2;
              if (d2 <= hitRadius + 3) return false;
            }
          }
        }
        return minSelfPost >= 26;
      }

      // 预测敌人命中（考虑平滑速度与墙面阻挡）
      function checkLeadHit(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, target, vel, cz, barrierActive, W, H, maxTime) {
        const res = evaluateShot(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, [target], cz, barrierActive, W, H, maxTime, target.id);
        if (res.hitSelf) return null;
        if (res.hitEnemyId === target.id && res.hitEnemyBounces === 0) {
          return { angle, time: res.hitEnemyTime, bounces: 0, minSelfPost: res.minSelfDistPostBounce };
        }
        if (!vel || Math.hypot(vel.vx, vel.vy) < 12) return null;

        // 对移动中的目标，再校验沿着弹道是否命中预测位置
        let bx = mx;
        let by = my;
        let vx = Math.cos(angle) * bulletSpeed;
        let vy = Math.sin(angle) * bulletSpeed;
        let bouncesLeft = maxBounces;
        let bouncesUsed = 0;
        let life = 0;
        let immune = 0;
        const steps = Math.ceil(Math.min(maxTime, 1.3) / SUB_DT);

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
            let hitRect = null;
            for (let i = 0; i < wallRects.length; i++) {
              if (circleRectHit(bx, by, bulletRadius, wallRects[i])) { hitRect = wallRects[i]; break; }
            }
            if (!hitRect && barrierActive && cz && borderRects &&
                prevX >= cz.x && prevX <= cz.x + cz.w &&
                prevY >= cz.y && prevY <= cz.y + cz.h) {
              for (let i = 0; i < 4; i++) {
                const br = borderRects[i];
                if (!circleRectHit(bx, by, bulletRadius, br)) continue;
                const outward = (br.side === 'left' && vx < 0) ||
                                (br.side === 'right' && vx > 0) ||
                                (br.side === 'top' && vy < 0) ||
                                (br.side === 'bottom' && vy > 0);
                if (outward) { hitRect = br; break; }
              }
            }
            if (hitRect) {
              if (bouncesLeft <= 0) break;
              const tmp = { x: bx, y: by };
              const n = pushOutOfRect(tmp, hitRect, bulletRadius);
              bx = tmp.x; by = tmp.y;
              if (Math.abs(n.nx) > Math.abs(n.ny)) vx = -vx;
              else vy = -vy;
              if (immune <= 0) { bouncesLeft -= 1; bouncesUsed += 1; immune = bounceImmune; }
            }
          }

          if (bouncesUsed === 0) {
            const pred = { x: target.x + vel.vx * life, y: target.y + vel.vy * life };
            resolveTankWalls(pred, wallRects, W, H, tankRadius);
            if (dist(bx, by, pred.x, pred.y) <= hitRadius - 1) {
              // 命中预测位置前确认全路径不误伤自己
              if (isShotSafeFullPath(mx, my, angle, bulletSpeed, maxBounces, selfPos, selfMoveVec, cz, barrierActive, W, H)) {
                return { angle, time: life, bounces: 0, minSelfPost: Infinity };
              }
              return null;
            }
          } else {
            break;
          }
        }
        return null;
      }

      // 通过镜像目标生成 1 次精确墙面/边界反弹候选角
      function collectOneBounceAngles(mx, my, target, W, H) {
        const angles = [];
        // 4 条场地外边界镜像
        const arenaMirrors = [
          { x: 2 * bulletRadius - target.x, y: target.y },
          { x: 2 * (W - bulletRadius) - target.x, y: target.y },
          { x: target.x, y: 2 * bulletRadius - target.y },
          { x: target.x, y: 2 * (H - bulletRadius) - target.y }
        ];
        for (let i = 0; i < arenaMirrors.length; i++) {
          angles.push(Math.atan2(arenaMirrors[i].y - my, arenaMirrors[i].x - mx));
        }

        // 所有内墙表面镜像
        const offset = bulletRadius;
        for (let i = 0; i < wallRects.length; i++) {
          const r = wallRects[i];
          if (r.horiz) {
            // 仅考虑距场地/目标合理范围内的墙面
            const mirrorTopY = 2 * (r.y1 - offset) - target.y;
            const mirrorBotY = 2 * (r.y2 + offset) - target.y;
            if (target.y < r.y1 && my < r.y1) angles.push(Math.atan2(mirrorTopY - my, target.x - mx));
            if (target.y > r.y2 && my > r.y2) angles.push(Math.atan2(mirrorBotY - my, target.x - mx));
          } else {
            const mirrorLeftX = 2 * (r.x1 - offset) - target.x;
            const mirrorRightX = 2 * (r.x2 + offset) - target.x;
            if (target.x < r.x1 && mx < r.x1) angles.push(Math.atan2(target.y - my, mirrorLeftX - mx));
            if (target.x > r.x2 && mx > r.x2) angles.push(Math.atan2(target.y - my, mirrorRightX - mx));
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

            // 检测新开局或回溯，清空内部状态
            if (state.tick <= lastTick) {
              resetInternalState();
            }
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

            // 更新内部冷却与毒圈累计计时
            estFireCooldown = Math.max(0, estFireCooldown - TICK_DT);
            if (prevAmmo !== null && self.ammo < prevAmmo) {
              estFireCooldown = fireCooldown;
            }
            prevAmmo = self.ammo;

            const inSafeNow = insideRect(self.x, self.y, sz, 0);
            if (!inSafeNow) {
              estZoneTimer += TICK_DT;
              if (estZoneTimer >= zoneDmgInterval) {
                estZoneTimer -= zoneDmgInterval;
              }
            }

            // 更新卡顿检测
            if (prevSelfX !== null && prevTriedMove) {
              const moved = dist(self.x, self.y, prevSelfX, prevSelfY);
              if (moved < 0.45) stuckTicks += 1;
              else stuckTicks = Math.max(0, stuckTicks - 2);
            } else {
              stuckTicks = 0;
            }

            // 周期性切换侧移方向，避免移动轨迹过于规律
            strafeFlipTimer -= TICK_DT;
            if (strafeFlipTimer <= 0) {
              strafeDir = -strafeDir;
              strafeFlipTimer = 1.3 + ((state.tick % 17) * 0.08);
            }

            // 更新敌方位置与速度估计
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

            // 更新在场子弹年龄与弹射免疫估计
            const bullets = Array.isArray(state.bullets) ? state.bullets : [];
            const seenBulletIds = new Set();
            let ownActiveBullets = 0;
            let ownBulletDangerNear = false;
            const simBullets = [];

            for (let i = 0; i < bullets.length; i++) {
              const b = bullets[i];
              seenBulletIds.add(b.id);
              if (b.ownerId === self.id) {
                ownActiveBullets += 1;
                if (dist(b.x, b.y, self.x, self.y) < 75) ownBulletDangerNear = true;
              }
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

              // 只前向推演距离/潜力相关的子弹（节省开销）
              const samples = simulateBullet(
                b.x, b.y, b.vx, b.vy, b.bouncesLeft, life, immune,
                cz, barrierActive, W, H, 1.3, true
              );
              simBullets.push({ b, samples });
            }
            for (const id of bulletTracker.keys()) {
              if (!seenBulletIds.has(id)) bulletTracker.delete(id);
            }

            // 选定主目标（综合距离、残血、直线射界、屏障单向优势）
            const selfInCenter = insideRect(self.x, self.y, cz, 0);
            let primaryTarget = null;
            let bestTargetScore = -Infinity;
            for (let i = 0; i < enemies.length; i++) {
              const en = enemies[i];
              const d = dist(self.x, self.y, en.x, en.y);
              const clear = hasClearLOS(self.x, self.y, en.x, en.y, wallRects);
              const enInCenter = insideRect(en.x, en.y, cz, 0);
              let s = -d;
              if (en.hp === 1) s += 260;
              else if (en.hp === 2) s += 80;
              if (clear) s += 160;
              if (barrierActive && !selfInCenter && enInCenter) s += 140;
              if (s > bestTargetScore) {
                bestTargetScore = s;
                primaryTarget = en;
              }
            }

            // 计算安全区目标与 BFS 回归方向
            const targetRect = getStageTargetRect(state.zoneStage, safeZones, cell);
            const needRotateNow = !inSafeNow ||
              (state.zonePhase === 'shrink' && !insideRect(self.x, self.y, targetRect, 22)) ||
              (state.zonePhase === 'wait' && state.nextShrinkIn <= 5 && !insideRect(self.x, self.y, targetRect, 24));

            let navPoint = null;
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
              );
              if (!navPoint) {
                navPoint = nearestPointInRect(self.x, self.y, navRect, pad);
              }
            }

            // 计算理想交战距离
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

            // 评估 24 个移动方向 + 原地静止
            let bestMoveAngle = null;
            let bestMoveScore = -Infinity;
            let minThreatTtiOverall = Infinity;

            const evalCandidates = MOVE_DIRS.concat([null]);
            // 用于检查原地静止的最小威胁时间
            for (let i = 0; i < simBullets.length; i++) {
              const samples = simBullets[i].samples;
              for (let k = 0; k < samples.length; k++) {
                const sp = samples[k];
                if (dist(sp.x, sp.y, self.x, self.y) < hitRadius + 10) {
                  if (sp.t < minThreatTtiOverall) minThreatTtiOverall = sp.t;
                  break;
                }
              }
            }

            const urgentZone = !inSafeNow ? (1.0 + (estZoneTimer / zoneDmgInterval) * 2.2) : 0;

            for (let c = 0; c < evalCandidates.length; c++) {
              const ang = evalCandidates[c];
              let score = 0;

              // 模拟未来 0.85s 内按此方向移动的自身轨迹（关键时刻采样）
              const vx = ang === null ? 0 : Math.cos(ang) * tankSpeed;
              const vy = ang === null ? 0 : Math.sin(ang) * tankSpeed;
              const simPos = { x: self.x, y: self.y };
              const next1 = { x: self.x + vx * TICK_DT, y: self.y + vy * TICK_DT };
              resolveTankWalls(next1, wallRects, W, H, tankRadius);

              // 若被墙挡住导致实际位移极小，对非 null 方向轻微降分
              if (ang !== null && dist(next1.x, next1.y, self.x, self.y) < 0.7) {
                score -= 45;
              }

              // 1. 子弹规避得分（绝对主导）
              let bulletPenalty = 0;
              const checkSteps = 100; // 100 个 1/120s 子步 ≈ 0.83s
              const stepPos = new Array(checkSteps);
              for (let s = 0; s < checkSteps; s++) {
                simPos.x += vx * SUB_DT;
                simPos.y += vy * SUB_DT;
                if (s % 4 === 0 || s < 16) {
                  resolveTankWalls(simPos, wallRects, W, H, tankRadius);
                }
                stepPos[s] = { x: simPos.x, y: simPos.y };
              }

              for (let i = 0; i < simBullets.length; i++) {
                const samples = simBullets[i].samples;
                const bOwner = simBullets[i].b.ownerId;
                let closest = Infinity;
                let closestT = Infinity;
                const lim = Math.min(samples.length, checkSteps);
                for (let s = 0; s < lim; s++) {
                  const sp = samples[s];
                  const tp = stepPos[s];
                  const d = dist(sp.x, sp.y, tp.x, tp.y);
                  if (d < closest) {
                    closest = d;
                    closestT = sp.t;
                  }
                  if (d < hitRadius + 1.5) break;
                }
                if (closest < hitRadius + 2.5) {
                  // 致命命中重罚（含己方子弹！）
                  bulletPenalty += 12000 / (closestT + 0.08);
                } else if (closest < hitRadius + 15) {
                  // 危险掠过罚分
                  const factor = (hitRadius + 15 - closest) / 15;
                  bulletPenalty += (1800 * factor) / (closestT + 0.14);
                } else if (closest < hitRadius + 26 && bOwner !== self.id) {
                  const factor = (hitRadius + 26 - closest) / 11;
                  bulletPenalty += (180 * factor) / (closestT + 0.25);
                }
              }
              score -= bulletPenalty;

              // 用于空间评估的中短期位置（约 0.25s 后）
              const probe = stepPos[29];

              // 2. 安全区回归（吃鸡毒圈）
              if (!inSafeNow) {
                const targetPt = navPoint || nearestPointInRect(self.x, self.y, sz, 26);
                const dBefore = dist(self.x, self.y, targetPt.x, targetPt.y);
                const dAfter = dist(probe.x, probe.y, targetPt.x, targetPt.y);
                score += (dBefore - dAfter) * (14 * urgentZone);
                if (insideRect(probe.x, probe.y, sz, 10)) score += 260 * urgentZone;
              } else if (needRotateNow && navPoint) {
                const dBefore = dist(self.x, self.y, navPoint.x, navPoint.y);
                const dAfter = dist(probe.x, probe.y, navPoint.x, navPoint.y);
                const weight = state.zonePhase === 'shrink' ? 9.5 : 4.5;
                score += (dBefore - dAfter) * weight;
              } else if (!insideRect(probe.x, probe.y, sz, 18)) {
                score -= 220;
              }

              // 3. 虚空屏障单向战术：激活后在内且目标在外时优先退出
              if (barrierActive && selfInCenter && primaryTarget && !insideRect(primaryTarget.x, primaryTarget.y, cz, 0)) {
                const outLeft = probe.x - cz.x;
                const outRight = cz.x + cz.w - probe.x;
                const outTop = probe.y - cz.y;
                const outBot = cz.y + cz.h - probe.y;
                const minEdge = Math.min(outLeft, outRight, outTop, outBot);
                if (!insideRect(probe.x, probe.y, cz, 0)) score += 160;
                else score -= minEdge * 1.4;
              }

              // 4. 墙距与防角落困死
              const wDist = minDistToWalls(probe.x, probe.y, wallRects);
              if (wDist < 22) score -= (22 - wDist) * 4.2;

              // 5. 与敌方交战控距、掩体与侧移
              if (primaryTarget) {
                const dEn = dist(probe.x, probe.y, primaryTarget.x, primaryTarget.y);
                if (dEn < 46) score -= (46 - dEn) * 8;
                else if (dEn < desiredMin) score -= (desiredMin - dEn) * 0.7;
                else if (dEn > desiredMax) score -= (dEn - desiredMax) * 0.55;

                // 装填期或残血时偏爱掩体；正常时偏爱适当侧移
                const enLOS = hasClearLOS(primaryTarget.x, primaryTarget.y, probe.x, probe.y, wallRects);
                if (self.ammo <= 1 || (self.hp === 1 && minThreatTtiOverall < 1.2)) {
                  if (!enLOS) score += 45;
                } else {
                  if (enLOS) score += 20;
                }

                // 避免直线迎面/背向敌方炮口，加入垂直侧移偏置
                if (ang !== null) {
                  const toEn = Math.atan2(primaryTarget.y - self.y, primaryTarget.x - self.x);
                  const strafeAngle = toEn + strafeDir * (Math.PI / 2);
                  const align = Math.cos(ang - strafeAngle);
                  score += align * (self.ammo <= 1 ? 36 : 26);
                }
              }

              // 多人混战时避免被夹击
              if (enemies.length >= 2) {
                for (let e = 0; e < enemies.length; e++) {
                  const dOther = dist(probe.x, probe.y, enemies[e].x, enemies[e].y);
                  if (dOther < 90) score -= (90 - dOther) * 2.2;
                }
              }

              // 6. 动量防抖 & 卡顿脱困
              if (ang !== null && lastMoveAngle !== null && stuckTicks < 6) {
                const diff = angleDiff(ang, lastMoveAngle);
                if (diff < 0.7) score += (0.7 - diff) * 20;
              }
              if (stuckTicks >= 6 && ang !== null && lastMoveAngle !== null) {
                // 连续卡住时强制偏向垂直方向逃离墙角
                const escapeDiff = angleDiff(ang, lastMoveAngle);
                if (escapeDiff > 1.1 && escapeDiff < 2.2) score += 90;
              }

              if (score > bestMoveScore) {
                bestMoveScore = score;
                bestMoveAngle = ang;
              }
            }

            // 计算移动后的预测车体位置与速度向量（与引擎先移后射顺序严格一致）
            const postSelf = { x: self.x, y: self.y };
            let selfMoveVec = { vx: 0, vy: 0 };
            if (bestMoveAngle !== null) {
              selfMoveVec = { vx: Math.cos(bestMoveAngle) * tankSpeed, vy: Math.sin(bestMoveAngle) * tankSpeed };
              postSelf.x += selfMoveVec.vx * TICK_DT;
              postSelf.y += selfMoveVec.vy * TICK_DT;
              resolveTankWalls(postSelf, wallRects, W, H, tankRadius);
            }

            // 射击求解器（两级：直射提前量 -> 墙面镜像反弹）
            let aim = primaryTarget
              ? Math.atan2(primaryTarget.y - postSelf.y, primaryTarget.x - postSelf.x)
              : (bestMoveAngle !== null ? bestMoveAngle : self.angle);
            let fire = false;

            const canFire = self.ammo > 0 && estFireCooldown <= 0.01;
            const holdForSelfBullets = ownActiveBullets >= 2 && ownBulletDangerNear;

            if (canFire && !holdForSelfBullets && primaryTarget) {
              // 虚空屏障内且主目标在外时，禁止向外部目标开火（否则反弹必打回内部）
              const blockedByBarrier = barrierActive &&
                insideRect(postSelf.x, postSelf.y, cz, 0) &&
                !insideRect(primaryTarget.x, primaryTarget.y, cz, 0);

              if (!blockedByBarrier) {
                let bestShot = null;

                // 第一级：直射提前量扫描（0 次反弹）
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

                    // 确保炮口本身不在墙内
                    let muzzleInWall = false;
                    for (let wi = 0; wi < wallRects.length; wi++) {
                      if (circleRectHit(mx, my, bulletRadius, wallRects[wi])) {
                        muzzleInWall = true;
                        break;
                      }
                    }
                    if (muzzleInWall) continue;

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

                // 第二级：墙面/边界镜像 1 次精确反弹（直射不可用且弹药充足时）
                if (!bestShot && self.ammo >= 2 && minThreatTtiOverall > 0.45) {
                  const bankAngles = collectOneBounceAngles(postSelf.x, postSelf.y, primaryTarget, W, H);
                  for (let bi = 0; bi < bankAngles.length; bi++) {
                    const ang = bankAngles[bi];
                    const mx = postSelf.x + Math.cos(ang) * muzzleOffset;
                    const my = postSelf.y + Math.sin(ang) * muzzleOffset;
                    let muzzleInWall = false;
                    for (let wi = 0; wi < wallRects.length; wi++) {
                      if (circleRectHit(mx, my, bulletRadius, wallRects[wi])) {
                        muzzleInWall = true;
                        break;
                      }
                    }
                    if (muzzleInWall) continue;

                    const res = evaluateShot(
                      mx, my, ang, bulletSpeed, maxBounces,
                      postSelf, selfMoveVec, enemies, cz, barrierActive, W, H, 1.25, primaryTarget.id
                    );
                    if (!res.hitSelf &&
                        res.hitEnemyId !== null &&
                        res.hitEnemyBounces === 1 &&
                        res.hitEnemyTime <= 1.25 &&
                        res.minSelfDistPostBounce >= 28) {
                      const scoreT = res.hitEnemyTime + (res.isPrimary ? 0.35 : 0.55);
                      if (!bestShot || scoreT < bestShot.scoreT) {
                        bestShot = { angle: ang, time: res.hitEnemyTime, bounces: 1, scoreT };
                      }
                    }
                  }
                }

                // 第三级：极保守的 2 次反弹机会扫射（满弹/高弹、无近身危险时）
                if (!bestShot && self.ammo >= 3 && minThreatTtiOverall > 0.7 && (state.tick % 3 === 0)) {
                  for (let k = 0; k < 36; k++) {
                    const ang = (k / 36) * Math.PI * 2 - Math.PI;
                    const mx = postSelf.x + Math.cos(ang) * muzzleOffset;
                    const my = postSelf.y + Math.sin(ang) * muzzleOffset;
                    const res = evaluateShot(
                      mx, my, ang, bulletSpeed, maxBounces,
                      postSelf, selfMoveVec, enemies, cz, barrierActive, W, H, 0.95, primaryTarget.id
                    );
                    if (!res.hitSelf &&
                        res.hitEnemyId !== null &&
                        res.hitEnemyBounces === 2 &&
                        res.hitEnemyTime <= 0.95 &&
                        res.minSelfDistPostBounce >= 32) {
                      bestShot = { angle: ang, time: res.hitEnemyTime, bounces: 2, scoreT: res.hitEnemyTime + 0.8 };
                      break;
                    }
                  }
                }

                if (bestShot) {
                  aim = bestShot.angle;
                  fire = true;
                }
              }
            }

            // 保存本帧状态用于下一帧追踪
            prevSelfX = self.x;
            prevSelfY = self.y;
            prevTriedMove = bestMoveAngle !== null;
            lastMoveAngle = bestMoveAngle;

            return {
              moveAngle: bestMoveAngle,
              aim,
              fire
            };
          } catch (_err) {
            return { moveAngle: null, aim: null, fire: false };
          }
        }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
