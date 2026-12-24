(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};

  function segDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2)) : 0;
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }
  function blocked(x, y, walls) {
    for (const w of walls) if (segDist(x, y, w.x1, w.y1, w.x2, w.y2) < 22) return true;
    return false;
  }
  function angleDiff(a, b) {
    return Math.atan2(Math.sin(a - b), Math.cos(a - b));
  }

  // 示例 AI：仅用于验证多坦克同场与控制器接口，不含任何技能
  TA.registerController({
    id: 'dummy',
    name: '示例 AI',
    color: '#ff8a4c',
    create() {
      return {
        decide(state) {
          const me = state.self;
          const z = state.safeZone;
          const cx = z.x + z.w / 2, cy = z.y + z.h / 2;
          const safe = me.x > z.x + 28 && me.x < z.x + z.w - 28 && me.y > z.y + 28 && me.y < z.y + z.h - 28;
          const enemies = state.tanks.filter(t => t.alive && t.id !== me.id)
            .sort((a, b) => Math.hypot(a.x - me.x, a.y - me.y) - Math.hypot(b.x - me.x, b.y - me.y));
          const enemy = enemies[0] || null;

          let tx = cx, ty = cy;
          if (safe && enemy) { tx = enemy.x; ty = enemy.y; }
          const dx = tx - me.x, dy = ty - me.y;
          const aim = enemy ? Math.atan2(enemy.y - me.y, enemy.x - me.x) : Math.atan2(dy, dx);

          // AI 支持 360° 任意角度移动：以目标方向为基准，按小角度偏移绕障
          const base = Math.atan2(dy, dx);
          const offsets = [0, 0.35, -0.35, 0.7, -0.7, 1.1, -1.1, 1.6, -1.6, 2.4, -2.4, Math.PI];
          let moveAngle = base;
          for (const off of offsets) {
            const a = base + off;
            if (!blocked(me.x + Math.cos(a) * 34, me.y + Math.sin(a) * 34, state.walls)) {
              moveAngle = a; break;
            }
          }
          const fire = !!enemy && me.ammo > 0 && Math.abs(angleDiff(aim, me.angle)) < 0.32;
          return { moveAngle, aim, fire };
        }
      };
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
