(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};

  const CELL = 80;
  const COLS = 12;
  const ROWS = 8;

  // 以参考截图为唯一基准，像素级提取的 38 段内墙：[x1, y1, x2, y2]（格点坐标 0..12 / 0..8）
  const INNER_WALLS = [
    // 水平墙段
    [3, 1, 4, 1], [6, 1, 7, 1], [8, 1, 9, 1], [10, 1, 11, 1],
    [1, 2, 2, 2], [4, 2, 5, 2],
    [2, 3, 3, 3], [7, 3, 8, 3], [9, 3, 10, 3],
    [0, 4, 1, 4], [11, 4, 12, 4],
    [2, 5, 3, 5], [4, 5, 5, 5], [9, 5, 10, 5],
    [7, 6, 8, 6], [10, 6, 11, 6],
    [1, 7, 2, 7], [3, 7, 4, 7], [5, 7, 6, 7], [8, 7, 9, 7],
    // 垂直墙段
    [1, 1, 1, 2], [1, 5, 1, 6], [2, 3, 2, 4], [3, 2, 3, 3], [3, 5, 3, 6],
    [4, 1, 4, 2], [4, 6, 4, 7], [5, 3, 5, 4], [6, 1, 6, 2], [6, 6, 6, 7],
    [7, 4, 7, 5], [8, 1, 8, 2], [8, 6, 8, 7], [9, 2, 9, 3], [9, 5, 9, 6],
    [10, 4, 10, 5], [11, 2, 11, 3], [11, 6, 11, 7]
  ];

  function buildWalls() {
    const walls = [];
    // 外墙：逐格分段，端帽节点与参考图一致
    for (let x = 0; x < COLS; x++) {
      walls.push({ x1: x * CELL, y1: 0, x2: (x + 1) * CELL, y2: 0, outer: true });
      walls.push({ x1: x * CELL, y1: ROWS * CELL, x2: (x + 1) * CELL, y2: ROWS * CELL, outer: true });
    }
    for (let y = 0; y < ROWS; y++) {
      walls.push({ x1: 0, y1: y * CELL, x2: 0, y2: (y + 1) * CELL, outer: true });
      walls.push({ x1: COLS * CELL, y1: y * CELL, x2: COLS * CELL, y2: (y + 1) * CELL, outer: true });
    }
    for (const [x1, y1, x2, y2] of INNER_WALLS) {
      walls.push({ x1: x1 * CELL, y1: y1 * CELL, x2: x2 * CELL, y2: y2 * CELL, outer: false });
    }
    return walls;
  }

  const SPAWN_POINTS = [
    { x: 1.5 * CELL, y: 3.5 * CELL },
    { x: 10.5 * CELL, y: 3.5 * CELL },
    { x: 3.5 * CELL, y: 1.5 * CELL },
    { x: 8.5 * CELL, y: 6.5 * CELL },
    { x: 1.5 * CELL, y: 6.5 * CELL },
    { x: 10.5 * CELL, y: 1.5 * CELL },
    { x: 5.5 * CELL, y: 1.5 * CELL },
    { x: 6.5 * CELL, y: 6.5 * CELL }
  ];

  // 安全区矩形统一按格线定义：[gx, gy, gw, gh]，边界落在地图格子线上
  function gridToRect([gx, gy, gw, gh]) {
    return { x: gx * CELL, y: gy * CELL, w: gw * CELL, h: gh * CELL };
  }

  // 中心黄色虚线标识（参考图 [5.1,2.1]~[6.9,5.9] 格），仅作视觉标识
  const centerZone = (() => {
    const r = gridToRect([5, 2, 2, 4]);
    const inset = 8;
    return {
      x: r.x + inset, y: r.y + inset, w: r.w - inset * 2, h: r.h - inset * 2,
      grid: [5, 2, 2, 4], inset
    };
  })();

  TA.CONFIG = {
    CELL, COLS, ROWS,
    arenaWidth: COLS * CELL,
    arenaHeight: ROWS * CELL,
    wallThick: 11,
    wallCapRadius: 7,
    walls: buildWalls(),
    centerZone,
    spawnPoints: SPAWN_POINTS,
    tickRate: 60,
    maxHp: 3,
    maxAmmo: 5,
    reloadInterval: 1.2,
    fireCooldown: 0.4,
    bulletSpeed: 420,
    bulletRadius: 4,
    bulletBounces: 3,
    bulletLifetime: 3.0,
    bounceImmune: 0.05,
    laserSpeed: 1680,        // 激光光束飞行速度(px/s) = 4 × bulletSpeed
    tankSpeed: 120,
    tankRadius: 15,
    // 初始安全区 = 地图外圈格子边界（全图），开局全地图可活动
    initialZoneGrid: [0, 0, COLS, ROWS],
    // 吃鸡式阶段缩圈：等待 -> 在 shrink 秒内匀速缩到 grid -> 保持到下一阶段
    safeZones: [
      { wait: 12, shrink: 10, grid: [1, 1, 10, 6] },
      { wait: 12, shrink: 10, grid: [3, 2, 6, 4] },
      { wait: 12, shrink: 10, grid: [4, 3, 4, 2] },
      { wait: 12, shrink: 10, grid: [5, 3, 2, 2] }
    ],
    zoneDamageInterval: 1.5,
    // 激光武器拾取物（激光射程/弹射/命中/伤害均直接复用普通子弹参数）
    pickup: {
      interval: 20,          // 刷新间隔(s)
      firstDelay: 15,        // 首刷时间(s)，之后每隔 interval 刷一个
      maxActive: 1,          // 场上同时存在上限
      radius: 15,            // 拾取判定半径(距格心)
      chargesPerPickup: 1,   // 每次拾取获得的激光次数
      maxLaserCharges: 1,    // 单辆坦克最多持有激光次数
      laserFxLife: 0.5       // 激光光束特效存留时间(s)，仅视觉、不影响判定
    },
    // 默认阵容：本地同屏双人（左侧 玩家1：WASD + 空格；右侧 玩家2：方向键 + Enter）
    // 仍可在左右下拉框把任一侧切换为 AI，或使用 ?agents=human,ai 等 URL 参数
    defaultRoster: ['human', 'human-p2'],
    defaultSeed: 20261224
  };
  TA.gridToRect = gridToRect;
})(typeof window !== 'undefined' ? window : globalThis);
