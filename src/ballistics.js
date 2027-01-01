(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};

  // 弹道物理深模块：墙体几何、圆-矩形碰撞、投射物推进与坦克-墙体推出。
  // engine 与所有 AI 控制器共用这一份实现——规则（墙厚、反弹、免疫期、子步、边界）只在这里定义。
  // 调用者只负责“什么时候推进一步、推多少 dt、命中坦克后怎么结算”，不再各自重建墙矩形或重写反弹。

  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;

  // 墙段 [x1,y1]-[x2,y2] → 加厚墙厚一半后的 AABB
  function wallToRect(w, wallThick) {
    const h = wallThick / 2;
    return w.y1 === w.y2
      ? { x1: Math.min(w.x1, w.x2), y1: w.y1 - h, x2: Math.max(w.x1, w.x2), y2: w.y1 + h }
      : { x1: w.x1 - h, y1: Math.min(w.y1, w.y2), x2: w.x1 + h, y2: Math.max(w.y1, w.y2) };
  }

  function buildWallRects(walls, wallThick) {
    const out = [];
    for (const w of walls || []) out.push(wallToRect(w, wallThick));
    return out;
  }

  // 圆与 AABB 相交（最近点距离 < r）
  function circleRectHit(cx, cy, r, rect) {
    const nx = clamp(cx, rect.x1, rect.x2);
    const ny = clamp(cy, rect.y1, rect.y2);
    const dx = cx - nx, dy = cy - ny;
    return dx * dx + dy * dy < r * r;
  }

  // 把圆推出矩形并返回法线 {nx, ny}（原地修改 body.x / body.y）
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
      body.y = rect.y2 + r + 0.5;
      return { nx: 0, ny: 1 };
    }
    const ux = dx / d, uy = dy / d;
    body.x = nx + ux * (r + 0.5);
    body.y = ny + uy * (r + 0.5);
    return { nx: ux, ny: uy };
  }

  // 场地 world：预计算墙矩形 + 网格桶（保持原墙段顺序，命中“第一段墙”与全量扫描一致）。
  // walls 缺省取当前 TA.CONFIG.walls；其余数值缺省取 TA.CONFIG，可显式覆盖。
  function createWorld(opts) {
    const o = opts || {};
    const C = TA.CONFIG || {};
    const walls = o.walls || C.walls || [];
    const wallThick = o.wallThick ?? C.wallThick ?? 11;
    const bulletRadius = o.bulletRadius ?? C.bulletRadius ?? 4;
    const bounceImmune = o.bounceImmune ?? C.bounceImmune ?? 0.05;
    const arenaWidth = o.arenaWidth ?? C.arenaWidth ?? 960;
    const arenaHeight = o.arenaHeight ?? C.arenaHeight ?? 640;
    const cell = o.cell ?? C.CELL ?? 80;
    const cols = o.cols ?? C.COLS ?? 12;
    const rows = o.rows ?? C.ROWS ?? 8;
    const gridMargin = o.gridMargin ?? 24; // 覆盖子弹半径 4 与坦克半径 15 的查询余量
    const rects = buildWallRects(walls, wallThick);

    const buckets = new Array(cols * rows);
    for (let i = 0; i < buckets.length; i++) buckets[i] = [];
    for (let i = 0; i < rects.length; i++) {
      const rc = rects[i];
      const c0 = clamp(Math.floor((rc.x1 - gridMargin) / cell), 0, cols - 1);
      const c1 = clamp(Math.floor((rc.x2 + gridMargin) / cell), 0, cols - 1);
      const r0 = clamp(Math.floor((rc.y1 - gridMargin) / cell), 0, rows - 1);
      const r1 = clamp(Math.floor((rc.y2 + gridMargin) / cell), 0, rows - 1);
      for (let ry = r0; ry <= r1; ry++) {
        for (let cx = c0; cx <= c1; cx++) buckets[ry * cols + cx].push(i);
      }
    }

    const world = {
      walls, wallThick, bulletRadius, bounceImmune, arenaWidth, arenaHeight,
      cell, cols, rows, gridMargin, rects, buckets,
      // 返回与圆 (x,y,r) 相交的第一段墙（墙段原顺序）；无命中返回 null
      hitWall(x, y, r) {
        const cx = clamp(Math.floor(x / cell), 0, cols - 1);
        const cy = clamp(Math.floor(y / cell), 0, rows - 1);
        const list = buckets[cy * cols + cx];
        for (let k = 0; k < list.length; k++) {
          const rect = rects[list[k]];
          if (circleRectHit(x, y, r, rect)) return rect;
        }
        return null;
      }
    };
    return world;
  }

  // 推进投射物一个子步：位移 → 场地边界镜面反弹 → 墙体推出 + 镜面反弹。
  // 入参 proj 需含 { x, y, vx, vy, bouncesLeft, bounceImmune }；bounceImmune 由调用者按自己的节拍递减。
  // 不检查坦克命中（坦克列表与伤害结算属于引擎 / 控制器的策略层）。
  // 返回 { dead, bounced, bouncedEdge, bouncedWall, edge, hitRect }：
  //   dead        弹射耗尽撞墙/边界，应销毁
  //   bounced     本次子步实际消耗了一次弹射（免疫期内贴墙重复接触返回 false）
  //   bouncedEdge 反弹来自场地边界；bouncedWall 反弹来自墙体
  //   hitRect     本次接触的墙矩形（无则 null）
  function stepProjectile(p, world, dt) {
    const r = world.bulletRadius, W = world.arenaWidth, H = world.arenaHeight;
    p.x += p.vx * dt;
    p.y += p.vy * dt;

    let edge = false;
    if (p.x < r) { p.x = r; p.vx = Math.abs(p.vx); edge = true; }
    else if (p.x > W - r) { p.x = W - r; p.vx = -Math.abs(p.vx); edge = true; }
    if (p.y < r) { p.y = r; p.vy = Math.abs(p.vy); edge = true; }
    else if (p.y > H - r) { p.y = H - r; p.vy = -Math.abs(p.vy); edge = true; }

    let bouncedEdge = false, bouncedWall = false, hitRect = null;
    if (edge) {
      if (p.bouncesLeft <= 0) {
        return { dead: true, bounced: false, bouncedEdge: false, bouncedWall: false, edge: true, hitRect: null };
      }
      if (p.bounceImmune <= 0) {
        p.bouncesLeft -= 1;
        p.bounceImmune = world.bounceImmune;
        bouncedEdge = true;
      }
    }

    const rect = world.hitWall(p.x, p.y, r);
    if (rect) {
      hitRect = rect;
      if (p.bouncesLeft <= 0) {
        return { dead: true, bounced: bouncedEdge, bouncedEdge, bouncedWall: false, edge, hitRect };
      }
      const n = pushOutOfRect(p, rect, r);
      if (Math.abs(n.nx) > Math.abs(n.ny)) p.vx = -p.vx;
      else p.vy = -p.vy;
      if (p.bounceImmune <= 0) {
        p.bouncesLeft -= 1;
        p.bounceImmune = world.bounceImmune;
        bouncedWall = true;
      }
    }

    return { dead: false, bounced: bouncedEdge || bouncedWall, bouncedEdge, bouncedWall, edge, hitRect };
  }

  // 坦克（圆）与场地边界 / 墙体的推出：与引擎 resolveTankWalls 同构
  function resolveCircle(body, radius, world) {
    const W = world.arenaWidth, H = world.arenaHeight;
    body.x = clamp(body.x, radius, W - radius);
    body.y = clamp(body.y, radius, H - radius);
    for (let k = 0; k < 3; k++) {
      let pushed = false;
      for (const rect of world.rects) {
        if (circleRectHit(body.x, body.y, radius, rect)) {
          pushOutOfRect(body, rect, radius);
          pushed = true;
        }
      }
      body.x = clamp(body.x, radius, W - radius);
      body.y = clamp(body.y, radius, H - radius);
      if (!pushed) break;
    }
  }

  TA.Ballistics = {
    wallToRect,
    buildWallRects,
    circleRectHit,
    pushOutOfRect,
    createWorld,
    step: stepProjectile,
    resolveCircle
  };
})(typeof window !== 'undefined' ? window : globalThis);
