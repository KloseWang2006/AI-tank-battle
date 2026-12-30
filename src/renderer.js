(function (root) {
  'use strict';
  const TA = root.TankArena = root.TankArena || {};
  const CFG = TA.CONFIG;
  const W = CFG.arenaWidth, H = CFG.arenaHeight;

  // 确定性地板暗块
  const TILES = [];
  for (let gy = 0; gy < CFG.ROWS; gy++) {
    for (let gx = 0; gx < CFG.COLS; gx++) {
      const h = (gx * 73856093 ^ gy * 19349663) >>> 0;
      if (h % 5 === 0) TILES.push({ x: gx * CFG.CELL, y: gy * CFG.CELL, a: 0.04 + (h % 3) * 0.015 });
    }
  }

  // 墙段节点（去重）用于铆钉端帽
  const JOINTS = new Set();
  for (const w of CFG.walls) {
    JOINTS.add(`${w.x1},${w.y1}`);
    JOINTS.add(`${w.x2},${w.y2}`);
  }

  class Renderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      const dpr = root.devicePixelRatio || 1;
      this.dpr = dpr;
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // 离屏缓存静态地板与墙体，保持原有图层顺序（安全区/中心框位于两者之间）
      this.floorCache = this.createOffscreen(dpr, c => this.drawFloor(c));
      this.wallsCache = this.createOffscreen(dpr, c => this.drawWalls(c));
    }

    createOffscreen(dpr, drawFn) {
      const off = document.createElement('canvas');
      off.width = W * dpr;
      off.height = H * dpr;
      const octx = off.getContext('2d');
      octx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawFn(octx);
      return off;
    }

    render(engine) {
      const ctx = this.ctx;
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(this.floorCache, 0, 0, W, H);
      this.drawSafeZone(ctx, engine.safeZone, engine.time, engine.zoneState);
      this.drawCenterZone(ctx, CFG.centerZone, engine.time);
      ctx.drawImage(this.wallsCache, 0, 0, W, H);
      this.drawPickups(ctx, engine.pickups, engine.time);
      this.drawEffects(ctx, engine.effects, 'under');
      for (const tank of engine.tanks) if (tank.alive) this.drawTank(ctx, tank, engine.safeZone, engine.time);
      for (const b of engine.bullets) this.drawBullet(ctx, b);
      this.drawLasers(ctx, engine.lasers);
      this.drawEffects(ctx, engine.effects, 'over');
    }

    drawFloor(ctx) {
      const bg = ctx.createLinearGradient(0, 0, W, H);
      bg.addColorStop(0, '#0d1626');
      bg.addColorStop(1, '#111d30');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);
      for (const t of TILES) {
        ctx.fillStyle = `rgba(120,160,220,${t.a})`;
        ctx.fillRect(t.x + 2, t.y + 2, CFG.CELL - 4, CFG.CELL - 4);
      }
      ctx.strokeStyle = 'rgba(92,124,170,0.09)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x <= W; x += CFG.CELL) { ctx.moveTo(x + .5, 0); ctx.lineTo(x + .5, H); }
      for (let y = 0; y <= H; y += CFG.CELL) { ctx.moveTo(0, y + .5); ctx.lineTo(W, y + .5); }
      ctx.stroke();
    }

    drawSafeZone(ctx, z, time, zoneState) {
      // 区外暗红遮罩（evenodd 挖空安全区）
      ctx.save();
      ctx.fillStyle = 'rgba(180, 48, 42, 0.15)';
      ctx.beginPath();
      ctx.rect(0, 0, W, H);
      ctx.rect(z.x, z.y, z.w, z.h);
      ctx.fill('evenodd');
      ctx.restore();

      // 缩圈边界用青蓝色，与中心黄色虚线标识区分；初始全图时不重复描边
      if (z.x > 0 || z.y > 0) {
        ctx.save();
        ctx.strokeStyle = '#5bd6ff';
        ctx.lineWidth = 2;
        ctx.setLineDash([8, 6]);
        ctx.lineDashOffset = -(time * 16) % 14;
        ctx.strokeRect(z.x + 1, z.y + 1, z.w - 2, z.h - 2);
        ctx.restore();
      }
      if (zoneState && zoneState.phase !== 'hold' && zoneState.target) {
        const t = zoneState.target;
        ctx.save();
        ctx.strokeStyle = 'rgba(91, 214, 255, 0.35)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 8]);
        ctx.strokeRect(t.x + 1, t.y + 1, t.w - 2, t.h - 2);
        ctx.restore();
      }
    }

    // 中心黄色虚线标识：按参考图还原（斜线阴影 + 虚线框 + 四角 + 同心圆准星）
    drawCenterZone(ctx, cz, time) {
      ctx.save();
      // 内部斜线阴影
      ctx.save();
      ctx.beginPath();
      ctx.rect(cz.x, cz.y, cz.w, cz.h);
      ctx.clip();
      ctx.strokeStyle = 'rgba(190, 215, 90, 0.09)';
      ctx.lineWidth = 1.5;
      for (let d = -cz.h; d < cz.w + cz.h; d += 14) {
        ctx.beginPath();
        ctx.moveTo(cz.x + d, cz.y);
        ctx.lineTo(cz.x + d - cz.h, cz.y + cz.h);
        ctx.stroke();
      }
      ctx.restore();

      // 黄绿虚线边框
      ctx.strokeStyle = '#b9d858';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([8, 5]);
      ctx.lineDashOffset = -(time * 10) % 13;
      ctx.strokeRect(cz.x, cz.y, cz.w, cz.h);
      ctx.setLineDash([]);

      // 四角 L 形装饰
      const L = 14;
      ctx.strokeStyle = '#d3ee6a';
      ctx.lineWidth = 2.4;
      for (const [cx, cy, sx, sy] of [
        [cz.x, cz.y, 1, 1], [cz.x + cz.w, cz.y, -1, 1],
        [cz.x, cz.y + cz.h, 1, -1], [cz.x + cz.w, cz.y + cz.h, -1, -1]
      ]) {
        ctx.beginPath();
        ctx.moveTo(cx + sx * L, cy); ctx.lineTo(cx, cy); ctx.lineTo(cx, cy + sy * L);
        ctx.stroke();
      }

      // 中心同心圆准星
      const cx = cz.x + cz.w / 2, cy = cz.y + cz.h / 2;
      ctx.strokeStyle = 'rgba(190, 220, 90, 0.25)';
      ctx.lineWidth = 2;
      for (const r of [24, 42, 60]) {
        ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.restore();
    }

    drawPickups(ctx, pickups, time) {
      for (const p of pickups) {
        const pulse = 0.5 + 0.5 * Math.sin(time * 5 + p.id);
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.shadowColor = '#7ef2ff';
        ctx.shadowBlur = 12 + pulse * 8;
        ctx.strokeStyle = `rgba(126,242,255,${0.35 + pulse * 0.35})`;
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(0, 0, 16 + pulse * 3, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = '#123a4a';
        ctx.strokeStyle = '#7ef2ff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(0, -12); ctx.lineTo(12, 0); ctx.lineTo(0, 12); ctx.lineTo(-12, 0);
        ctx.closePath(); ctx.fill(); ctx.stroke();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(-6, 0); ctx.lineTo(6, 0); ctx.stroke();
        ctx.fillStyle = '#7ef2ff';
        ctx.beginPath(); ctx.arc(0, 0, 2.5, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
    }

    drawLasers(ctx, lasers) {
      const fxLife = (CFG.pickup && CFG.pickup.laserFxLife) || 0.5;
      for (const l of lasers) {
        const pts = l.verts;
        if (!pts || pts.length === 0) continue;
        // 飞行中亮度恒定（头部高亮）；结束后按 laserFxLife 线性淡出
        const a = l.alive ? 1 : Math.max(0, 1 - l.fade / fxLife);
        if (a <= 0) continue;
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        const stroke = (width, color, alpha) => {
          ctx.strokeStyle = color;
          ctx.lineWidth = width;
          ctx.globalAlpha = alpha * a;
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
          if (l.alive) ctx.lineTo(l.x, l.y);
          ctx.stroke();
        };
        ctx.shadowColor = '#7ef2ff';
        ctx.shadowBlur = 18;
        stroke(14, '#7ef2ff', 0.22);
        stroke(6, l.color, 0.75);
        stroke(2, '#ffffff', 0.95);
        if (l.alive) {
          // 光束头部高亮光点
          ctx.shadowColor = '#ffffff';
          ctx.shadowBlur = 22;
          ctx.globalAlpha = 0.95;
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(l.x, l.y, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 0.55;
          ctx.fillStyle = l.color;
          ctx.beginPath();
          ctx.arc(l.x, l.y, 10, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    drawWalls(ctx) {
      ctx.save();
      ctx.lineCap = 'round';
      // 阴影
      ctx.strokeStyle = 'rgba(0,0,0,0.45)';
      ctx.lineWidth = CFG.wallThick + 5;
      ctx.beginPath();
      for (const w of CFG.walls) { ctx.moveTo(w.x1, w.y1 + 3); ctx.lineTo(w.x2, w.y2 + 3); }
      ctx.stroke();
      // 管体
      ctx.strokeStyle = '#46547a';
      ctx.lineWidth = CFG.wallThick;
      ctx.beginPath();
      for (const w of CFG.walls) { ctx.moveTo(w.x1, w.y1); ctx.lineTo(w.x2, w.y2); }
      ctx.stroke();
      // 高光
      ctx.strokeStyle = 'rgba(150,170,220,0.38)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (const w of CFG.walls) { ctx.moveTo(w.x1, w.y1 - 2); ctx.lineTo(w.x2, w.y2 - 2); }
      ctx.stroke();
      // 节点铆钉
      for (const key of JOINTS) {
        const [x, y] = key.split(',').map(Number);
        ctx.fillStyle = '#55648d';
        ctx.beginPath(); ctx.arc(x, y, CFG.wallCapRadius, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = 'rgba(165,185,235,0.55)';
        ctx.beginPath(); ctx.arc(x - 1.5, y - 1.5, 4.2, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#303b5b';
        ctx.beginPath(); ctx.arc(x, y, 2, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }

    drawTank(ctx, tank, zone, time) {
      const outside = tank.x < zone.x || tank.x > zone.x + zone.w || tank.y < zone.y || tank.y > zone.y + zone.h;
      ctx.save();
      ctx.translate(tank.x, tank.y);

      // 阴影
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath(); ctx.ellipse(0, 4, 20, 17, 0, 0, Math.PI * 2); ctx.fill();

      ctx.save();
      ctx.rotate(tank.angle);
      // 履带
      ctx.fillStyle = '#222b36';
      this.roundRect(ctx, -17, -17, 34, 7, 2); ctx.fill();
      this.roundRect(ctx, -17, 10, 34, 7, 2); ctx.fill();
      // 车体
      ctx.fillStyle = '#2d3947';
      ctx.strokeStyle = tank.color;
      ctx.lineWidth = 2.2;
      this.roundRect(ctx, -16, -12, 32, 24, 6); ctx.fill(); ctx.stroke();
      // 炮管
      ctx.fillStyle = tank.color;
      this.roundRect(ctx, 4, -3.5, 24, 7, 2); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.45)';
      ctx.fillRect(6, -2.5, 20, 1.5);
      // 炮塔
      ctx.fillStyle = '#1a2430';
      ctx.strokeStyle = tank.color;
      ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(0, 0, 10, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = tank.color;
      ctx.beginPath(); ctx.arc(0, 0, 4.5, 0, Math.PI * 2); ctx.fill();
      ctx.restore();

      // 区外红闪
      if (outside) {
        ctx.strokeStyle = `rgba(255,90,70,${0.5 + 0.35 * Math.sin(time * 12)})`;
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(0, 0, 22, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.restore();

      // 头顶血条 / 弹药 / 名称
      const bx = tank.x - 24, by = tank.y - 37;
      ctx.save();
      ctx.font = 'bold 11px -apple-system, "PingFang SC", sans-serif';
      ctx.textAlign = 'center';
      const label = tank.name;
      const tw = Math.max(34, ctx.measureText(label).width + 12);
      ctx.fillStyle = 'rgba(10,18,28,0.82)';
      this.roundRect(ctx, tank.x - tw / 2, by - 16, tw, 16, 4); ctx.fill();
      ctx.fillStyle = tank.color;
      ctx.fillText(label, tank.x, by - 4);

      for (let i = 0; i < tank.maxHp; i++) {
        ctx.fillStyle = i < tank.hp ? '#4be08a' : 'rgba(255,255,255,0.16)';
        ctx.fillRect(bx + i * 17, by + 1, 14, 4);
      }
      for (let i = 0; i < tank.maxAmmo; i++) {
        ctx.fillStyle = i < tank.ammo ? '#ffc857' : 'rgba(255,255,255,0.14)';
        ctx.fillRect(bx + i * 10, by + 7, 7, 3);
      }
      ctx.restore();
    }

    drawBullet(ctx, b) {
      ctx.save();
      ctx.strokeStyle = b.color;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.globalAlpha = 0.45;
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - b.vx * 0.025, b.y - b.vy * 0.025);
      ctx.stroke();
      // 用半透明同心圆替代 shadowBlur，降低大量子弹时的渲染开销
      const outerR = CFG.bulletRadius + 4 + b.bouncesLeft * 1.4;
      const innerR = CFG.bulletRadius + 1.8 + b.bouncesLeft * 0.6;
      ctx.fillStyle = b.color;
      ctx.globalAlpha = 0.16;
      ctx.beginPath(); ctx.arc(b.x, b.y, outerR, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 0.32;
      ctx.beginPath(); ctx.arc(b.x, b.y, innerR, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = b.bouncesLeft > 0 ? '#ffffff' : '#ffd7a0';
      ctx.beginPath(); ctx.arc(b.x, b.y, CFG.bulletRadius, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    drawEffects(ctx, effects, layer) {
      for (const fx of effects) {
        const p = fx.age / fx.life;
        const under = fx.type === 'bounce' || fx.type === 'muzzle';
        if ((layer === 'under') !== under) continue;
        ctx.save();
        ctx.globalAlpha = 1 - p;
        if (fx.type === 'bounce' || fx.type === 'muzzle') {
          ctx.strokeStyle = fx.color;
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(fx.x, fx.y, 4 + p * (fx.type === 'bounce' ? 16 : 10), 0, Math.PI * 2); ctx.stroke();
        } else {
          ctx.fillStyle = fx.color;
          ctx.beginPath(); ctx.arc(fx.x, fx.y, (fx.type === 'death' ? 12 : 6) + p * (fx.type === 'death' ? 34 : 18), 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(fx.x, fx.y, (fx.type === 'death' ? 16 : 8) + p * (fx.type === 'death' ? 42 : 22), 0, Math.PI * 2); ctx.stroke();
        }
        ctx.restore();
      }
    }

    roundRect(ctx, x, y, w, h, r) {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    }
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒`;
  }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  class HUD {
    constructor(engine) {
      this.engine = engine;
      this.clock = document.getElementById('clock');
      this.shrinkClock = document.getElementById('shrinkClock');
      this.panels = [document.getElementById('panelLeft'), document.getElementById('panelRight')];
      this.result = document.getElementById('resultOverlay');
      this.resultTitle = document.getElementById('resultTitle');
      this.resultBody = document.getElementById('resultBody');
      this.lastShown = false;
      this.cardRefs = [];
      this.lastClock = '';
      this.lastShrink = '';
    }

    buildPanels() {
      const tanks = this.engine.tanks;
      const boxes = this.panels.map(p => {
        let box = p.querySelector('.cards');
        if (!box) { box = document.createElement('div'); box.className = 'cards'; p.appendChild(box); }
        box.innerHTML = '';
        return box;
      });
      this.cardRefs = [];
      this.lastClock = '';
      this.lastShrink = '';
      tanks.forEach((t, i) => {
        const panel = boxes[i % 2];
        const card = document.createElement('div');
        card.className = 'tank-card';
        card.dataset.id = t.id;
        card.innerHTML = `
          <div class="tank-head"><span class="tank-dot" style="background:${t.color}"></span><span class="tank-name"></span></div>
          <div class="tank-hint" hidden></div>
          <div class="metric-label">血量 <span class="hp-text"></span></div>
          <div class="pips hp-pips"></div>
          <div class="metric-label">弹药 <span class="ammo-text"></span></div>
          <div class="pips ammo-pips"></div>
          <div class="stat-line"></div>
          <div class="laser-badge" hidden>激光就绪 · 下次射击发射</div>
          <div class="state-badge">作战中</div>`;
        panel.appendChild(card);
        const hintEl = card.querySelector('.tank-hint');
        if (t.hint) {
          hintEl.textContent = t.hint;
          hintEl.hidden = false;
        }
        const hpBox = card.querySelector('.hp-pips');
        const amBox = card.querySelector('.ammo-pips');
        const hpPips = [];
        const amPips = [];
        for (let j = 0; j < t.maxHp; j++) {
          const el = document.createElement('i');
          hpBox.appendChild(el);
          hpPips.push(el);
        }
        for (let j = 0; j < t.maxAmmo; j++) {
          const el = document.createElement('i');
          amBox.appendChild(el);
          amPips.push(el);
        }
        this.cardRefs.push({
          nameEl: card.querySelector('.tank-name'),
          hpTextEl: card.querySelector('.hp-text'),
          ammoTextEl: card.querySelector('.ammo-text'),
          hpPips,
          amPips,
          statEl: card.querySelector('.stat-line'),
          badgeEl: card.querySelector('.state-badge'),
          laserEl: card.querySelector('.laser-badge'),
          prev: { name: null, hp: null, maxHp: t.maxHp, ammo: null, maxAmmo: t.maxAmmo, stat: null, alive: null, laser: null }
        });
      });
    }

    update() {
      const e = this.engine;
      const clockText = fmtTime(e.time);
      if (clockText !== this.lastClock) {
        this.lastClock = clockText;
        this.clock.textContent = clockText;
      }
      const zs = e.zoneState;
      let shrinkText;
      if (zs.phase === 'wait') {
        shrinkText = `第 ${zs.stage} 阶段 · ${Math.ceil(zs.nextShrinkIn)}秒后缩圈`;
      } else if (zs.phase === 'shrink') {
        shrinkText = `第 ${zs.stage} 阶段 · 收缩中 ${Math.ceil(zs.shrinkRemaining)}秒`;
      } else {
        shrinkText = '最终安全区';
      }
      if (shrinkText !== this.lastShrink) {
        this.lastShrink = shrinkText;
        this.shrinkClock.textContent = shrinkText;
      }
      e.tanks.forEach((t, i) => {
        const ref = this.cardRefs[i];
        if (!ref) return;
        const p = ref.prev;
        if (t.name !== p.name) {
          p.name = t.name;
          ref.nameEl.textContent = t.name;
        }
        if (t.hp !== p.hp || t.maxHp !== p.maxHp) {
          p.hp = t.hp;
          p.maxHp = t.maxHp;
          ref.hpTextEl.textContent = `${t.hp} / ${t.maxHp}`;
          for (let j = 0; j < ref.hpPips.length; j++) {
            ref.hpPips[j].className = j < t.hp ? 'on' : '';
          }
        }
        if (t.ammo !== p.ammo || t.maxAmmo !== p.maxAmmo) {
          p.ammo = t.ammo;
          p.maxAmmo = t.maxAmmo;
          ref.ammoTextEl.textContent = `${t.ammo} / ${t.maxAmmo}`;
          for (let j = 0; j < ref.amPips.length; j++) {
            ref.amPips[j].className = j < t.ammo ? 'on' : '';
          }
        }
        const statText = `命中 ${t.hits} · 击杀 ${t.kills} · 区外伤 ${t.zoneDamage}`;
        if (statText !== p.stat) {
          p.stat = statText;
          ref.statEl.textContent = statText;
        }
        if (t.alive !== p.alive) {
          p.alive = t.alive;
          ref.badgeEl.textContent = t.alive ? '作战中' : '已淘汰';
          ref.badgeEl.className = 'state-badge' + (t.alive ? '' : ' dead');
        }
        if (t.laserCharges !== p.laser) {
          p.laser = t.laserCharges;
          ref.laserEl.hidden = !(t.laserCharges > 0);
        }
      });
      if (e.phase === 'ended' && !this.lastShown) {
        this.lastShown = true;
        const r = e.result;
        this.resultTitle.textContent = r.draw ? '平局 · 全员淘汰' : `${r.winnerName} 获胜`;
        this.resultTitle.style.color = r.draw ? '#ff8a6a' : (e.winner ? e.winner.color : '#fff');
        this.resultBody.innerHTML = r.stats.map(s =>
          `<div class="res-row"><b>${esc(s.name)}</b><span>命中 ${s.hits} · 击杀 ${s.kills} · 区外扣血 ${s.zoneDamage} · 剩余血量 ${s.hp}</span></div>`
        ).join('') + `<div class="res-tip">对局时长 ${fmtTime(r.time)} · 按 R 或点击「重新开始」再来一局</div>`;
        this.result.hidden = false;
      } else if (e.phase === 'running' && this.lastShown) {
        this.lastShown = false;
        this.result.hidden = true;
      }
    }
  }

  TA.Renderer = Renderer;
  TA.HUD = HUD;
})(typeof window !== 'undefined' ? window : globalThis);
