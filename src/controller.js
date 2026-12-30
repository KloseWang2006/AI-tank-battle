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

  // 内置人类控制器（本地同屏双人）：
  //   玩家1（左侧）：WASD 移动，空格 射击，鼠标左键亦可开火
  //   玩家2（右侧）：方向键 移动，Enter 射击
  // 两套按键各自维护独立的按键集合，同一帧内互不干扰、可同时按住；方向键/空格/Enter 均阻止默认行为，避免页面滚动或误触按钮。
  const p1Keys = new Set();
  const p2Keys = new Set();
  let mouseFire = false;      // 左键按住中（仅玩家1）
  let mouseFireLatch = false; // 左键短按锁存，保证至少触发一帧开火

  const P1_DIR = { KeyW: 'up', KeyS: 'down', KeyA: 'left', KeyD: 'right' };
  const P2_DIR = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  // 表单控件（例如两侧的下拉框）获得焦点时，不拦截键盘，保证控件本身可用；
  // 鼠标改选选手后 applyRoster 会主动 blur，因此正常对局中焦点不会停留在控件上。
  const isFormTarget = el => !!el && (el.tagName === 'SELECT' || el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' || el.isContentEditable === true);
  const isButtonTarget = el => !!el && (el.tagName === 'BUTTON' || el.tagName === 'A');
  const isEnterCode = code => code === 'Enter' || code === 'NumpadEnter';

  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', e => {
      if (isFormTarget(e.target)) return;
      // Enter 留给聚焦中的按钮/链接（例如键盘 Tab 到「开始游戏」后按 Enter 激活），此时不触发玩家2开火
      if (isEnterCode(e.code) && isButtonTarget(e.target)) return;
      let handled = false;
      const d1 = P1_DIR[e.code];
      if (d1) { p1Keys.add(d1); handled = true; }
      if (e.code === 'Space') { p1Keys.add('fire'); handled = true; }
      const d2 = P2_DIR[e.code];
      if (d2) { p2Keys.add(d2); handled = true; }
      if (isEnterCode(e.code)) { p2Keys.add('fire'); handled = true; }
      if (handled) e.preventDefault();
    });
    window.addEventListener('keyup', e => {
      const d1 = P1_DIR[e.code];
      if (d1) p1Keys.delete(d1);
      if (e.code === 'Space') p1Keys.delete('fire');
      const d2 = P2_DIR[e.code];
      if (d2) p2Keys.delete(d2);
      if (isEnterCode(e.code)) p2Keys.delete('fire');
    });
    window.addEventListener('blur', () => {
      p1Keys.clear();
      p2Keys.clear();
      mouseFire = false;
      mouseFireLatch = false;
    });
    window.addEventListener('mouseup', e => { if (e.button === 0) mouseFire = false; });

    // 鼠标左键开火：仅绑定在战场画布上，归玩家1；点在按钮 / 面板上不触发，避免点击「开始游戏」等误开火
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

  // 清空所有已按下的键（重开 / 切换选手 / 回到开始界面时调用，避免残留按键造成“幽灵移动”）
  function resetInput() {
    p1Keys.clear();
    p2Keys.clear();
    mouseFire = false;
    mouseFireLatch = false;
  }
  TA.resetInput = resetInput;

  function makeHumanController(keys, allowMouse) {
    return {
      decide() {
        const dx = (keys.has('right') ? 1 : 0) - (keys.has('left') ? 1 : 0);
        const dy = (keys.has('down') ? 1 : 0) - (keys.has('up') ? 1 : 0);
        const moveAngle = (dx || dy) ? Math.atan2(dy, dx) : null;
        let fire = keys.has('fire');
        if (allowMouse) {
          fire = fire || mouseFire || mouseFireLatch;
          mouseFireLatch = false;
        }
        return { moveAngle, aim: null, fire };
      }
    };
  }

  registerController({
    id: 'human',
    name: '玩家1',
    color: '#38e0a4',
    movementMode: '8dir',
    hint: 'WASD 移动 · 空格 射击',
    create() {
      mouseFireLatch = false;
      return makeHumanController(p1Keys, true);
    }
  });

  registerController({
    id: 'human-p2',
    name: '玩家2',
    color: '#ff7ad9',
    movementMode: '8dir',
    hint: '方向键 移动 · Enter 射击',
    create() {
      return makeHumanController(p2Keys, false);
    }
  });

  TA.registerController = registerController;
  TA.setController = setController;
  TA.getController = getController;
  TA.listControllers = listControllers;
  TA.normalizeAction = normalizeAction;
})(typeof window !== 'undefined' ? window : globalThis);
