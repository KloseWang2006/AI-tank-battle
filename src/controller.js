(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};
  const registry = new Map();
  const MOVE_ANGLE = {
    right: 0, 'down-right': Math.PI / 4, down: Math.PI / 2, 'down-left': 3 * Math.PI / 4,
    left: Math.PI, 'up-left': -3 * Math.PI / 4, up: -Math.PI / 2, 'up-right': -Math.PI / 4
  };
  const VALID_MOVES = new Set([...Object.keys(MOVE_ANGLE), null]);

  function normalizeAction(action) {
    if (!action || typeof action !== 'object') return { move: null, moveAngle: null, aim: null, fire: false };
    const move = VALID_MOVES.has(action.move) ? action.move : null;
    const moveAngle = Number.isFinite(action.moveAngle) ? action.moveAngle : (move ? MOVE_ANGLE[move] : null);
    const aim = Number.isFinite(action.aim) ? action.aim : null;
    return { move, moveAngle, aim, fire: action.fire === true };
  }
  TA.MOVE_ANGLE = MOVE_ANGLE;

  function registerController(def) {
    if (!def || typeof def.id !== 'string' || !def.id || typeof def.create !== 'function') {
      throw new Error('registerController 需要 { id: string, create(ctx) }');
    }
    registry.set(def.id, def);
    return def;
  }

  function setController(id, def) {
    const merged = Object.assign({}, def, { id });
    registerController(merged);
    // 对局中动态替换：立即生效，保留坦克当前状态
    const engine = TA.currentEngine;
    if (engine && engine.tanks) {
      const tank = engine.tanks.find(t => t.id === id);
      if (tank) {
        tank.name = merged.name || id;
        tank.color = merged.color || tank.color;
        tank.movementMode = merged.movementMode || 'free';
        try {
          tank.controller = merged.create({ rng: engine.rng, config: TA.CONFIG, id });
        } catch (err) {
          engine.onEvent('controllerError', { id, error: err });
        }
      }
    }
    return merged;
  }

  function getController(id) { return registry.get(id) || null; }
  function listControllers() { return Array.from(registry.values()); }

  // 内置人类控制器：WASD / 方向键移动（8 方向），空格 / 鼠标左键射击
  const keys = new Set();
  let mouseFire = false;      // 左键按住中
  let mouseFireLatch = false; // 左键短按锁存，保证至少触发一帧开火
  if (typeof window !== 'undefined') {
    const map = {
      KeyW: 'up', ArrowUp: 'up', KeyS: 'down', ArrowDown: 'down',
      KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right'
    };
    window.addEventListener('keydown', e => {
      if (map[e.code]) { keys.add(map[e.code]); e.preventDefault(); }
      if (e.code === 'Space') { keys.add('fire'); e.preventDefault(); }
    });
    window.addEventListener('keyup', e => {
      if (map[e.code]) keys.delete(map[e.code]);
      if (e.code === 'Space') keys.delete('fire');
    });
    window.addEventListener('blur', () => { keys.clear(); mouseFire = false; });
    window.addEventListener('mouseup', e => { if (e.button === 0) mouseFire = false; });

    // 鼠标左键开火：仅绑定在战场画布上，按住连发；点在按钮 / 面板上不触发
    const bindMouseFire = () => {
      const canvas = typeof document !== 'undefined' ? document.getElementById('canvas') : null;
      if (!canvas) return;
      canvas.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        mouseFire = true;
        mouseFireLatch = true;
      });
    };
    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindMouseFire);
      else bindMouseFire();
    }
  }

  registerController({
    id: 'human',
    name: '你 (WASD)',
    color: '#38e0a4',
    movementMode: '8dir',
    create() {
      return {
        decide() {
          const dx = (keys.has('right') ? 1 : 0) - (keys.has('left') ? 1 : 0);
          const dy = (keys.has('down') ? 1 : 0) - (keys.has('up') ? 1 : 0);
          const moveAngle = (dx || dy) ? Math.atan2(dy, dx) : null;
          const fire = keys.has('fire') || mouseFire || mouseFireLatch;
          mouseFireLatch = false;
          return { moveAngle, aim: null, fire };
        }
      };
    }
  });

  TA.registerController = registerController;
  TA.setController = setController;
  TA.getController = getController;
  TA.listControllers = listControllers;
  TA.normalizeAction = normalizeAction;
})(typeof window !== 'undefined' ? window : globalThis);
