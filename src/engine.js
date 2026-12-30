(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};
  const CFG = TA.CONFIG;

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;

  const WALL_RECTS = CFG.walls.map(w => {
    const h = CFG.wallThick / 2;
    return w.y1 === w.y2
      ? { x1: Math.min(w.x1, w.x2), y1: w.y1 - h, x2: Math.max(w.x1, w.x2), y2: w.y1 + h }
      : { x1: w.x1 - h, y1: Math.min(w.y1, w.y2), x2: w.x1 + h, y2: Math.max(w.y1, w.y2) };
  });

  // 中心黄色区域仅作视觉标识，不参与任何碰撞
  const CZ = CFG.centerZone;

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

  function circleRectHit(cx, cy, r, rect) {
    const nx = clamp(cx, rect.x1, rect.x2);
    const ny = clamp(cy, rect.y1, rect.y2);
    const dx = cx - nx, dy = cy - ny;
    return dx * dx + dy * dy < r * r;
  }

  // 8 方向量化：吸附到最近的 45° 倍数
  const quantizeAngle = a => Math.round(a / (Math.PI / 4)) * (Math.PI / 4);

  // 初始朝向：面向场地中心（左侧朝右、右侧朝左）。
  // 若正前方 220px 内有墙体（出生点贴近墙面时，首发子弹不足 1 秒就会反弹回来命中原地不动的自己，几乎无法反应），
  // 则改为面向场地中心的竖直方向（上半场朝下 / 下半场朝上）。实测全部出生点改向后正前方净空均 ≥ 269px，
  // 站桩首发也要 1.2s 以上才会被自己的反弹子弹命中，双方开局第一枪不再“贴脸自伤”。
  // 仅影响出生瞬间的炮口朝向，之后照常由移动 / 瞄准决定。
  const SPAWN_FACING_SAFE_DIST = 220;
  function wallAheadWithin(x, y, angle, dist) {
    const cx = Math.cos(angle), cy = Math.sin(angle);
    for (let s = 0; s <= dist; s += 4) {
      const px = x + cx * s, py = y + cy * s;
      for (const rect of WALL_RECTS) {
        if (circleRectHit(px, py, CFG.bulletRadius + 2, rect)) return true;
      }
    }
    return false;
  }
  function initialFacing(p) {
    let facing = p.x > CFG.arenaWidth / 2 ? Math.PI : 0;
    if (wallAheadWithin(p.x, p.y, facing, SPAWN_FACING_SAFE_DIST)) {
      facing = p.y > CFG.arenaHeight / 2 ? -Math.PI / 2 : Math.PI / 2;
    }
    return facing;
  }

  class Engine {
    constructor(opts = {}) {
      this.seed = opts.seed ?? CFG.defaultSeed;
      this.roster = (opts.roster || CFG.defaultRoster).slice();
      this.onEvent = opts.onEvent || (() => {});
      this.reset(this.roster, this.seed);
    }

    reset(roster, seed) {
      if (roster) this.roster = roster.slice();
      if (seed !== undefined) this.seed = seed;
      this.rng = mulberry32(this.seed);
      this.tick = 0;
      this.time = 0;
      this.phase = 'running';
      this.winner = null;
      this.result = null;
      this.tanks = [];
      this.bullets = [];
      this.effects = [];
      this.pickups = [];
      this.lasers = [];
      this.pickupTimer = Math.max(0, CFG.pickup.interval - (CFG.pickup.firstDelay ?? 0));
      this.nextPickupId = 1;
      this.nextBulletId = 1;
      this.zoneState = this.computeZoneState(0);
      this.safeZone = this.zoneState.rect;

      // 出生点：2 辆对战时从 4 组中心对称出生点对里按种子随机选一组；左侧选手始终在左、右侧选手始终在右
      // （保持左右侧别不变且完全对称公平，同时让不同种子/每次重开产生不同开局；≥3 辆按出生点表顺序）
      const P = CFG.spawnPoints;
      const pairCount = Math.floor(P.length / 2);
      let spawns = null;
      if (this.roster.length === 2 && pairCount > 0) {
        const pi = Math.floor(this.rng() * pairCount) % pairCount;
        spawns = [P[pi * 2], P[pi * 2 + 1]]; // 每组前半为左侧点、后半为右侧点
      }

      this.roster.forEach((id, idx) => {
        const def = TA.getController(id);
        if (!def) return;
        const p = spawns ? spawns[idx] : P[idx % P.length];
        const facing = initialFacing(p); // 初始朝向场地中心（贴墙出生时改用竖直朝中心方向，避免开局必然自伤）
        let ctrl;
        try {
          ctrl = def.create({ rng: this.rng, config: CFG, id });
        } catch (err) {
          this.onEvent('controllerError', { id, error: err });
          ctrl = null;
        }
        this.tanks.push({
          id, name: def.name || id, color: def.color || '#ffffff',
          hint: def.hint || '',
          movementMode: def.movementMode || 'free',
          x: p.x, y: p.y, angle: facing,
          hp: CFG.maxHp, maxHp: CFG.maxHp,
          ammo: CFG.maxAmmo, maxAmmo: CFG.maxAmmo,
          reloadTimer: 0, fireTimer: 0, zoneTimer: 0, laserCharges: 0,
          alive: true, hits: 0, kills: 0, shots: 0, selfHits: 0, zoneDamage: 0, damageTaken: 0,
          controller: ctrl
        });
      });
      this.onEvent('reset', { tanks: this.tanks });
      return this;
    }

    computeZoneState(time) {
      const zones = CFG.safeZones;
      let cur = TA.gridToRect(CFG.initialZoneGrid);
      let t = time;
      for (let i = 0; i < zones.length; i++) {
        const z = zones[i];
        const target = TA.gridToRect(z.grid);
        if (t < z.wait) {
          return { rect: cur, phase: 'wait', stage: i + 1,
            nextShrinkIn: z.wait - t, shrinkRemaining: z.shrink, target };
        }
        t -= z.wait;
        if (t < z.shrink) {
          const p = t / z.shrink;
          return {
            rect: {
              x: cur.x + (target.x - cur.x) * p,
              y: cur.y + (target.y - cur.y) * p,
              w: cur.w + (target.w - cur.w) * p,
              h: cur.h + (target.h - cur.h) * p
            },
            phase: 'shrink', stage: i + 1, nextShrinkIn: 0,
            shrinkRemaining: z.shrink - t, target
          };
        }
        t -= z.shrink;
        cur = target;
      }
      return { rect: cur, phase: 'hold', stage: zones.length,
        nextShrinkIn: 0, shrinkRemaining: 0, target: cur };
    }

    computeSafeZone(time) {
      return this.computeZoneState(time).rect;
    }

    snapshotFor(tank) {
      return {
        tick: this.tick,
        time: this.time,
        arena: { width: CFG.arenaWidth, height: CFG.arenaHeight },
        walls: CFG.walls.map(w => ({ x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2 })),
        safeZone: { ...this.safeZone },
        centerZone: { x: CZ.x, y: CZ.y, w: CZ.w, h: CZ.h },
        centerBarrierActive: this.zoneBarrierActive(),
        zonePhase: this.zoneState.phase,
        zoneStage: this.zoneState.stage,
        nextShrinkIn: this.zoneState.nextShrinkIn,
        self: {
          id: tank.id, x: tank.x, y: tank.y, angle: tank.angle,
          hp: tank.hp, maxHp: tank.maxHp, ammo: tank.ammo, maxAmmo: tank.maxAmmo,
          reloadProgress: tank.ammo >= tank.maxAmmo ? 1 : tank.reloadTimer / CFG.reloadInterval,
          laserCharges: tank.laserCharges,
          alive: tank.alive
        },
        tanks: this.tanks.map(t => ({
          id: t.id, x: t.x, y: t.y, angle: t.angle, hp: t.hp, ammo: t.ammo,
          laserCharges: t.laserCharges, alive: t.alive
        })),
        bullets: this.bullets.map(b => ({
          id: b.id, ownerId: b.ownerId, x: b.x, y: b.y, vx: b.vx, vy: b.vy,
          bouncesLeft: b.bouncesLeft
        })),
        pickups: this.pickups.map(p => ({ id: p.id, x: p.x, y: p.y })),
        lasers: this.lasers.filter(l => l.alive).map(l => ({
          id: l.id, ownerId: l.ownerId, x: l.x, y: l.y, vx: l.vx, vy: l.vy,
          bouncesLeft: l.bouncesLeft
        })),
        config: {
          tankSpeed: CFG.tankSpeed, bulletSpeed: CFG.bulletSpeed,
          bulletBounces: CFG.bulletBounces, maxHp: CFG.maxHp,
          maxAmmo: CFG.maxAmmo, reloadInterval: CFG.reloadInterval,
          pickupInterval: CFG.pickup.interval, pickupMaxActive: CFG.pickup.maxActive,
          pickupRadius: CFG.pickup.radius,
          bulletLifetime: CFG.bulletLifetime, fireCooldown: CFG.fireCooldown,
          laserSpeed: CFG.laserSpeed
        }
      };
    }

    emitEffect(type, x, y, color) {
      this.effects.push({ type, x, y, color, age: 0, life: type === 'death' ? 0.65 : 0.3 });
    }

    damage(tank, amount, attacker, source) {
      if (!tank.alive) return;
      tank.hp = Math.max(0, tank.hp - amount);
      tank.damageTaken += amount;
      if (source === 'zone') tank.zoneDamage += amount;
      if (attacker) {
        attacker.hits += 1;
        if (attacker === tank) tank.selfHits += 1;
        if (tank.hp === 0) attacker.kills += 1;
      }
      this.emitEffect('hit', tank.x, tank.y, tank.color);
      if (tank.hp === 0) {
        tank.alive = false;
        this.emitEffect('death', tank.x, tank.y, tank.color);
        this.onEvent('death', { tank });
      }
    }

    fire(tank) {
      const b = {
        id: this.nextBulletId++,
        ownerId: tank.id,
        x: tank.x + Math.cos(tank.angle) * (CFG.tankRadius + 8),
        y: tank.y + Math.sin(tank.angle) * (CFG.tankRadius + 8),
        vx: Math.cos(tank.angle) * CFG.bulletSpeed,
        vy: Math.sin(tank.angle) * CFG.bulletSpeed,
        bouncesLeft: CFG.bulletBounces,
        bounceImmune: 0,
        life: 0,
        color: tank.color
      };
      this.bullets.push(b);
      tank.ammo -= 1;
      tank.fireTimer = CFG.fireCooldown;
      tank.shots += 1;
      this.emitEffect('muzzle', b.x, b.y, tank.color);
    }

    // 激光：发射后成为高速飞行光束（速度 CFG.laserSpeed = 4 × 子弹速度），
    // 与普通子弹共用炮口/反弹/命中规则：最多反弹 bulletBounces 次，弹射耗尽后撞墙/边界即消失，
    // 命中任意存活坦克（含发射者自身）扣 1 HP 并停止；不受 bulletLifetime 存活上限约束。
    fireLaser(tank) {
      const a = tank.angle;
      const x = tank.x + Math.cos(a) * (CFG.tankRadius + 8);
      const y = tank.y + Math.sin(a) * (CFG.tankRadius + 8);
      const l = {
        id: this.nextBulletId++,
        ownerId: tank.id,
        color: tank.color,
        x, y,
        vx: Math.cos(a) * CFG.laserSpeed,
        vy: Math.sin(a) * CFG.laserSpeed,
        bouncesLeft: CFG.bulletBounces,
        bounceImmune: 0,
        verts: [{ x, y }],   // 已走过的折线顶点（起点 + 各次反弹点；结束后含终点）
        alive: true,         // true=飞行中；false=已结束，fade 计时后移除
        fade: 0
      };
      this.lasers.push(l);
      tank.laserCharges -= 1;
      tank.fireTimer = CFG.fireCooldown;
      tank.shots += 1;
      this.emitEffect('muzzle', x, y, tank.color);
      this.onEvent('laser', { tank, laser: l });
    }

    // 推进所有在飞激光光束（每个子步位移 ≤ 4 px，避免高速穿模）
    advanceLasers(dt) {
      const LS = CFG.laserSpeed;
      const n = Math.max(2, Math.ceil(LS * dt / 4));
      const sub = dt / n;
      for (let i = 0; i < this.lasers.length; i++) {
        const l = this.lasers[i];
        if (!l.alive) continue;
        for (let s = 0; s < n && l.alive; s++) {
          l.bounceImmune = Math.max(0, l.bounceImmune - sub);
          const prev = { x: l.x, y: l.y };
          const vx0 = l.vx, vy0 = l.vy;
          l.x += l.vx * sub;
          l.y += l.vy * sub;
          const deadBoundary = this.resolveBulletBoundary(l);
          const deadWall = deadBoundary ? false : this.resolveBulletBarriers(l, prev);
          if (deadBoundary || deadWall) {
            l.verts.push({ x: l.x, y: l.y });
            l.alive = false; l.fade = 0;
            break;
          }
          if (l.vx !== vx0 || l.vy !== vy0) l.verts.push({ x: l.x, y: l.y });
          if (this.resolveBulletTanks(l, 'laser')) {
            l.verts.push({ x: l.x, y: l.y });
            l.alive = false; l.fade = 0;
            break;
          }
        }
      }
    }

    // 在当前安全区内的可通行、未占用格心随机刷新激光拾取物（刷新后即使被毒区覆盖也不会消失）
    spawnPickup() {
      const z = this.safeZone;
      const pr = CFG.pickup.radius;
      const cands = [];
      for (let gy = 0; gy < CFG.ROWS; gy++) {
        for (let gx = 0; gx < CFG.COLS; gx++) {
          const x = (gx + 0.5) * CFG.CELL, y = (gy + 0.5) * CFG.CELL;
          if (x < z.x + pr || x > z.x + z.w - pr || y < z.y + pr || y > z.y + z.h - pr) continue;
          let walkable = true;
          for (const r of WALL_RECTS) {
            if (circleRectHit(x, y, CFG.tankRadius + 2, r)) { walkable = false; break; }
          }
          if (!walkable) continue;
          if (this.tanks.some(t => t.alive && Math.hypot(t.x - x, t.y - y) < CFG.tankRadius + pr + 4)) continue;
          if (this.pickups.some(p => Math.hypot(p.x - x, p.y - y) < pr * 2 + 4)) continue;
          cands.push({ x, y });
        }
      }
      if (!cands.length) return false;
      const c = cands[Math.floor(this.rng() * cands.length)];
      const pickup = { id: this.nextPickupId++, x: c.x, y: c.y, age: 0 };
      this.pickups.push(pickup);
      this.onEvent('pickupSpawn', { pickup });
      return true;
    }

    checkPickup(tank) {
      if (!tank.alive) return;
      const r = CFG.pickup.radius + CFG.tankRadius;
      for (let i = this.pickups.length - 1; i >= 0; i--) {
        const p = this.pickups[i];
        if ((tank.x - p.x) ** 2 + (tank.y - p.y) ** 2 <= r * r) {
          tank.laserCharges = Math.min(CFG.pickup.maxLaserCharges,
            tank.laserCharges + CFG.pickup.chargesPerPickup);
          this.pickups.splice(i, 1);
          this.emitEffect('pickup', p.x, p.y, '#7ef2ff');
          this.onEvent('pickup', { tank, pickup: p });
        }
      }
    }

    step(dt = 1 / CFG.tickRate) {
      if (this.phase !== 'running') {
        this.updateEffects(dt);
        return;
      }
      this.tick += 1;
      this.time += dt;
      this.zoneState = this.computeZoneState(this.time);
      this.safeZone = this.zoneState.rect;

      // 激光拾取物：按间隔刷新（新拾取物仍只刷在当前安全区内；已被毒区覆盖的拾取物不会消失，坦克可进毒区拾取）
      const pc = CFG.pickup;
      this.pickupTimer += dt;
      if (this.pickupTimer + 1e-9 >= pc.interval) {
        if (this.pickups.length < pc.maxActive) {
          this.pickupTimer -= pc.interval;
          this.spawnPickup();
        } else {
          this.pickupTimer = pc.interval;
        }
      }

      // 1. 控制器决策与坦克移动/装填/射击
      for (const tank of this.tanks) {
        if (!tank.alive || !tank.controller) continue;
        let action;
        try {
          action = TA.normalizeAction(tank.controller.decide(this.snapshotFor(tank)));
        } catch (err) {
          this.onEvent('controllerError', { id: tank.id, error: err });
          action = { move: null, moveAngle: null, aim: null, fire: false };
        }
        const is8 = tank.movementMode === '8dir';
        let moveAngle = action.moveAngle;
        if (moveAngle !== null) {
          if (is8) moveAngle = quantizeAngle(moveAngle);
          tank.x += Math.cos(moveAngle) * CFG.tankSpeed * dt;
          tank.y += Math.sin(moveAngle) * CFG.tankSpeed * dt;
          this.resolveTankWalls(tank);
        }
        if (action.aim !== null) tank.angle = is8 ? quantizeAngle(action.aim) : action.aim;
        else if (moveAngle !== null) tank.angle = moveAngle;
        this.checkPickup(tank);

        tank.fireTimer = Math.max(0, tank.fireTimer - dt);
        if (tank.ammo < tank.maxAmmo) {
          tank.reloadTimer += dt;
          while (tank.reloadTimer + 1e-9 >= CFG.reloadInterval && tank.ammo < tank.maxAmmo) {
            tank.reloadTimer -= CFG.reloadInterval;
            tank.ammo += 1;
          }
        } else {
          tank.reloadTimer = 0;
        }
        if (action.fire && tank.fireTimer <= 0 && (tank.ammo > 0 || tank.laserCharges > 0)) {
          if (tank.laserCharges > 0) this.fireLaser(tank);
          else this.fire(tank);
        }
      }

      // 坦克间软分离
      for (let i = 0; i < this.tanks.length; i++) {
        const a = this.tanks[i];
        if (!a.alive) continue;
        for (let j = i + 1; j < this.tanks.length; j++) {
          const b = this.tanks[j];
          if (!b.alive) continue;
          const dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.hypot(dx, dy);
          const minD = CFG.tankRadius * 2;
          if (d > 1e-6 && d < minD) {
            const push = (minD - d) / 2;
            a.x -= dx / d * push; a.y -= dy / d * push;
            b.x += dx / d * push; b.y += dy / d * push;
            this.resolveTankWalls(a);
            this.resolveTankWalls(b);
          }
        }
      }

      // 2. 子弹推进与弹射
      const SUBSTEPS = 2;
      for (let i = this.bullets.length - 1; i >= 0; i--) {
        const b = this.bullets[i];
        b.life += dt;
        b.bounceImmune = Math.max(0, b.bounceImmune - dt);
        let dead = b.life >= CFG.bulletLifetime;
        const sub = dt / SUBSTEPS;
        for (let s = 0; s < SUBSTEPS && !dead; s++) {
          const prev = { x: b.x, y: b.y };
          b.x += b.vx * sub;
          b.y += b.vy * sub;
          dead = this.resolveBulletBoundary(b);
          if (dead) break;
          dead = this.resolveBulletBarriers(b, prev);
          if (dead) break;
          dead = this.resolveBulletTanks(b);
        }
        if (dead) this.bullets.splice(i, 1);
      }

      // 2b. 激光光束推进（高速飞行 + 反弹）
      this.advanceLasers(dt);

      // 3. 安全区持续扣血
      const z = this.safeZone;
      for (const tank of this.tanks) {
        if (!tank.alive) continue;
        const inside = tank.x >= z.x && tank.x <= z.x + z.w && tank.y >= z.y && tank.y <= z.y + z.h;
        if (!inside) {
          tank.zoneTimer += dt;
          while (tank.zoneTimer + 1e-9 >= CFG.zoneDamageInterval) {
            tank.zoneTimer -= CFG.zoneDamageInterval;
            this.damage(tank, 1, null, 'zone');
          }
        }
      }

      // 4. 胜负判定
      const alive = this.tanks.filter(t => t.alive);
      if (alive.length <= 1) {
        this.phase = 'ended';
        this.winner = alive.length === 1 ? alive[0] : null;
        this.result = {
          winner: this.winner ? this.winner.id : null,
          winnerName: this.winner ? this.winner.name : '平局',
          draw: !this.winner,
          time: this.time,
          stats: this.tanks.map(t => ({
            id: t.id, name: t.name, hp: t.hp, alive: t.alive,
            shots: t.shots, hits: t.hits, kills: t.kills, zoneDamage: t.zoneDamage
          }))
        };
        this.onEvent('end', this.result);
      }

      this.updateEffects(dt);
    }

    resolveTankWalls(tank) {
      const r = CFG.tankRadius;
      tank.x = clamp(tank.x, r, CFG.arenaWidth - r);
      tank.y = clamp(tank.y, r, CFG.arenaHeight - r);
      for (let k = 0; k < 3; k++) {
        let pushed = false;
        for (const rect of WALL_RECTS) {
          if (circleRectHit(tank.x, tank.y, r, rect)) {
            pushOutOfRect(tank, rect, r);
            pushed = true;
          }
        }
        tank.x = clamp(tank.x, r, CFG.arenaWidth - r);
        tank.y = clamp(tank.y, r, CFG.arenaHeight - r);
        if (!pushed) break;
      }
    }

    resolveBulletBoundary(b) {
      const r = CFG.bulletRadius;
      let hit = false;
      if (b.x < r) { b.x = r; b.vx = Math.abs(b.vx); hit = true; }
      else if (b.x > CFG.arenaWidth - r) { b.x = CFG.arenaWidth - r; b.vx = -Math.abs(b.vx); hit = true; }
      if (b.y < r) { b.y = r; b.vy = Math.abs(b.vy); hit = true; }
      else if (b.y > CFG.arenaHeight - r) { b.y = CFG.arenaHeight - r; b.vy = -Math.abs(b.vy); hit = true; }
      if (hit) {
        if (b.bouncesLeft <= 0) return true;
        if (b.bounceImmune <= 0) {
          b.bouncesLeft -= 1;
          b.bounceImmune = CFG.bounceImmune;
          this.emitEffect('bounce', b.x, b.y, b.color);
        }
      }
      return false;
    }

    zoneBarrierActive() {
      return false; // 中心区域仅作视觉标识
    }

    resolveBulletBarriers(b) {
      const r = CFG.bulletRadius;
      let hitRect = null;
      for (const rect of WALL_RECTS) {
        if (circleRectHit(b.x, b.y, r, rect)) { hitRect = rect; break; }
      }
      if (!hitRect) return false;
      if (b.bouncesLeft <= 0) return true;
      const n = pushOutOfRect(b, hitRect, r);
      // 物理上必须离开墙面；免疫期内（同一弹射的墙角）不再重复扣次数
      if (Math.abs(n.nx) > Math.abs(n.ny)) b.vx = -b.vx;
      else b.vy = -b.vy;
      if (b.bounceImmune <= 0) {
        b.bouncesLeft -= 1;
        b.bounceImmune = CFG.bounceImmune;
        this.emitEffect('bounce', b.x, b.y, b.color);
        this.onEvent('bounce', { bullet: b });
      }
      return false;
    }

    resolveBulletTanks(b, source = 'bullet') {
      const r = CFG.bulletRadius + CFG.tankRadius;
      for (const tank of this.tanks) {
        if (!tank.alive) continue; // 包含发射者自身：反弹后命中自己同样扣血
        const dx = tank.x - b.x, dy = tank.y - b.y;
        if (dx * dx + dy * dy <= r * r) {
          const attacker = this.tanks.find(t => t.id === b.ownerId) || null;
          this.damage(tank, 1, attacker, source);
          return true;
        }
      }
      return false;
    }

    updateEffects(dt) {
      for (let i = this.effects.length - 1; i >= 0; i--) {
        this.effects[i].age += dt;
        if (this.effects[i].age >= this.effects[i].life) this.effects.splice(i, 1);
      }
      const laserFxLife = CFG.pickup.laserFxLife || 0.5;
      for (let i = this.lasers.length - 1; i >= 0; i--) {
        const l = this.lasers[i];
        if (l.alive) continue;
        l.fade += dt;
        if (l.fade >= laserFxLife) this.lasers.splice(i, 1);
      }
      for (const p of this.pickups) p.age += dt;
    }
  }

  TA.Engine = Engine;
  TA.wallRects = WALL_RECTS;
})(typeof window !== 'undefined' ? window : globalThis);
