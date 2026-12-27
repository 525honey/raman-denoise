/* ============================================================
   instrument-sim-module.js · 虚拟拉曼光谱仪仿真采集（负责人 C 扩展）
   ------------------------------------------------------------
   职责：模拟真实仪器操作流程（设参数 → 点采集 → 读数据），
         生成带荧光背景 / 白噪声 / 宇宙尖峰的拉曼光谱，
         完成后通过 Raman.EVENTS.SIM_ACQUIRED 广播给输入端。
   对外接口：Raman.Simulator.init()
   ============================================================ */

(function (R) {
  'use strict';

  /* 常见样品的拉曼特征峰：[峰位 cm^-1, 相对强度, 半高宽] */
  const SAMPLES = {
    silicon:  { name: '单晶硅片',   peaks: [[300, 70, 22], [520, 1000, 6], [960, 110, 16]] },
    graphene: { name: '石墨烯薄膜', peaks: [[1350, 820, 20], [1582, 1000, 16], [2700, 620, 34]] },
    benzene:  { name: '苯液体',     peaks: [[992, 1000, 8], [1178, 230, 10], [1585, 460, 11], [3064, 380, 15]] },
    mix:      { name: '复合样品',   peaks: [[520, 720, 7], [1002, 900, 9], [1350, 620, 19], [1585, 980, 15], [2700, 430, 30], [2930, 360, 18]] }
  };

  const LASER_FLUORESCENCE = { 532: 1.0, 633: 0.55, 785: 0.18 };

  function gaussian(x, center, width) {
    return Math.exp(-Math.pow(x - center, 2) / (2 * width * width));
  }
  function randn() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  const Simulator = {
    init() {
      this.startBtn = document.getElementById('sim-start-btn');
      this.progress = document.getElementById('sim-progress');
      this.progressBar = document.getElementById('sim-progress-bar');
      this.status = document.getElementById('sim-status');
      this.screen = document.getElementById('sim-screen');
      this.running = false;
      this.bindEvents();
      this.updateLaserHint();
      this.buildAugmentation();
    },

    bindEvents() {
      const self = this;
      this.startBtn.addEventListener('click', () => self.acquire());
      document.getElementById('sim-laser').addEventListener('change', () => self.updateLaserHint());
      document.getElementById('sim-sample').addEventListener('change', () => self.updateLaserHint());

      const pairs = [
        ['sim-power', 'out-sim-power', v => v + '%'],
        ['sim-integration', 'out-sim-integration', v => (v / 10).toFixed(1) + ' s'],
        ['sim-accumulations', 'out-sim-acc', v => v + ' 次'],
        ['sim-noise', 'out-sim-noise', v => v + '%']
      ];
      pairs.forEach(([id, outId, fmt]) => {
        const el = document.getElementById(id), out = document.getElementById(outId);
        if (el && out) {
          out.textContent = fmt(Number(el.value));
          el.addEventListener('input', () => { out.textContent = fmt(Number(el.value)); });
        }
      });
    },

    updateLaserHint() {
      const laser = Number(document.getElementById('sim-laser').value);
      const sample = document.getElementById('sim-sample').value;
      const fluo = LASER_FLUORESCENCE[laser] || 0.5;
      const hint = fluo > 0.8 ? '短波长激发强，荧光背景明显' : fluo > 0.3 ? '中等荧光背景' : '近红外激发，荧光背景较弱';
      const el = document.getElementById('sim-laser-hint');
      if (el) el.textContent = hint + ' · 样品：' + SAMPLES[sample].name;
    },

    readParams() {
      return {
        sample: document.getElementById('sim-sample').value,
        laser: Number(document.getElementById('sim-laser').value),
        power: Number(document.getElementById('sim-power').value),
        integration: Number(document.getElementById('sim-integration').value) / 10,
        accumulations: Number(document.getElementById('sim-accumulations').value),
        noise: Number(document.getElementById('sim-noise').value),
        fluorescence: document.getElementById('sim-fluorescence').checked,
        cosmic: document.getElementById('sim-cosmic').checked
      };
    },

    acquire() {
      if (this.running) return;
      const p = this.readParams();
      this.running = true;
      this.startBtn.disabled = true;
      this.screen.classList.add('active');

      const steps = [
        { pct: 15, text: '激光预热 · ' + p.laser + ' nm / ' + p.power + '% 功率' },
        { pct: 40, text: '光栅扫描 · 400–3200 cm⁻¹' },
        { pct: 70, text: '信号累加 · ' + p.accumulations + ' 次 × ' + p.integration + ' s' },
        { pct: 92, text: '模数转换与数据读取…' }
      ];
      steps.forEach((s, i) => {
        setTimeout(() => {
          this.progressBar.style.width = s.pct + '%';
          this.progress.textContent = s.pct + '%';
          this.status.textContent = s.text;
        }, 260 * (i + 1));
      });

      setTimeout(() => {
        const spec = this.generate(p, { reference: true });
        R.State.acquisition = p;
        this.status.textContent = '采集完成 · ' + spec.meta.points + ' 点已送入输入端';
        this.progressBar.style.width = '100%';
        this.progress.textContent = '100%';
        this.screen.classList.remove('active');
        this.running = false;
        this.startBtn.disabled = false;
        R.Bus.emit(R.EVENTS.SIM_ACQUIRED, spec);
      }, 260 * (steps.length + 1));
    },

    /* 生成模拟光谱：真实峰 + 荧光背景 + 白噪声 + 宇宙尖峰
       p.reference === true 时把"干净真值"也放进 meta.cleanY（用于指标 RMSE / 相关系数） */
    generate(p, opts) {
      opts = opts || {};
      const n = 600, x = [], y = [];
      const peaks = SAMPLES[p.sample].peaks;
      const fluoScale = LASER_FLUORESCENCE[p.laser] || 0.5;
      const powerFactor = 0.3 + p.power / 70;
      const sigma = (p.noise / 100) * 75 * Math.sqrt(powerFactor) /
                    Math.sqrt(Math.max(0.1, p.integration) * Math.max(1, p.accumulations));

      const clean = opts.reference ? [] : null;
      for (let i = 0; i < n; i++) {
        const shift = 400 + i * (2800 / (n - 1));
        let val = 120; // 暗电流基线
        peaks.forEach(([c, a, w]) => {
          val += a * powerFactor * gaussian(shift, c, w / 2.3548);
        });
        if (p.fluorescence) {
          val += 950 * fluoScale * powerFactor * gaussian(shift, 1750, 900);
          val += 260 * fluoScale * powerFactor * (shift / 3200);
        }
        if (clean) clean.push(Math.max(0, val));
        val += randn() * sigma;
        x.push(shift);
        y.push(Math.max(0, val));
      }

      if (p.cosmic) {
        const count = 1 + Math.floor(Math.random() * 3);
        for (let k = 0; k < count; k++) {
          const idx = Math.floor(Math.random() * n);
          y[idx] += 2500 + Math.random() * 3500;
        }
      }

      const meta = {
        source: 'sim:' + p.sample,
        simulated: true,
        laser: p.laser,
        sample: SAMPLES[p.sample].name,
        power: p.power,
        integration: p.integration,
        accumulations: p.accumulations,
        noiseLevel: p.noise
      };
      if (clean) meta.cleanY = clean;
      return R.makeSpectrum(x, y, meta);
    },

    /* ---------- 数据增强：批量合成不同噪声/荧光强度的含噪光谱 ---------- */
    buildAugmentation() {
      const grid = document.getElementById('aug-grid');
      if (!grid) return;
      const selects = ['sim-sample', 'sim-laser', 'sim-power', 'sim-integration', 'sim-accumulations', 'sim-fluorescence', 'sim-cosmic'];
      const base = {};
      selects.forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        base[id] = el.type === 'checkbox' ? el.checked : el.value;
      });
      grid.innerHTML =
        '<label class="sim-field"><span>样品</span><select id="aug-sample" class="select-ctrl">' +
          Object.entries(SAMPLES).map(([k, v]) => '<option value="' + k + '"' + (k === base['sim-sample'] ? ' selected' : '') + '>' + v.name + '</option>').join('') +
        '</select></label>' +
        '<label class="sim-field"><span>噪声范围 <output id="out-aug-noise">10–90%</output></span>' +
          '<div class="aug-range"><input type="range" id="aug-noise-min" min="0" max="100" value="10"><input type="range" id="aug-noise-max" min="0" max="100" value="90"></div></label>' +
        '<label class="sim-field"><span>每组条数</span><select id="aug-count" class="select-ctrl">' +
          [1, 2, 3, 4, 5].map(n => '<option value="' + n + '"' + (n === 2 ? ' selected' : '') + '>' + n + ' 条</option>').join('') +
        '</select></label>' +
        '<label class="sim-field"><span>激光波长</span><select id="aug-laser" class="select-ctrl">' +
          [532, 633, 785].map(l => '<option value="' + l + '"' + (String(l) === base['sim-laser'] ? ' selected' : '') + '>' + l + ' nm</option>').join('') +
        '</select></label>';
      const nmin = document.getElementById('aug-noise-min'), nmax = document.getElementById('aug-noise-max'), out = document.getElementById('out-aug-noise');
      const upd = () => { out.textContent = nmin.value + '–' + nmax.value + '%'; if (Number(nmin.value) > Number(nmax.value)) nmax.value = nmin.value; };
      nmin.addEventListener('input', upd); nmax.addEventListener('input', upd); upd();

      const gen = document.getElementById('aug-generate-btn');
      if (gen) {
        const clone = gen.cloneNode(true);
        gen.parentNode.replaceChild(clone, gen);
        clone.addEventListener('click', () => {
          const p = {
            sample: document.getElementById('aug-sample').value,
            laser: Number(document.getElementById('aug-laser').value),
            power: Number(base['sim-power']),
            integration: Number(base['sim-integration']) / 10,
            accumulations: Number(base['sim-accumulations']),
            noise: 50,
            fluorescence: !!base['sim-fluorescence'],
            cosmic: !!base['sim-cosmic']
          };
          const count = Number(document.getElementById('aug-count').value);
          const lo = Number(nmin.value), hi = Number(nmax.value);
          const list = [];
          for (let i = 0; i < count; i++) {
            const noise = count > 1 ? lo + (hi - lo) * i / (count - 1) : lo;
            const spec = this.generate(Object.assign({}, p, { noise }), { reference: true });
            spec.meta.augmentation = { run: i + 1, noise };
            spec.meta.source = 'aug:' + p.sample + '_noise' + Math.round(noise);
            list.push(spec);
          }
          R.State.augmented = (R.State.augmented || []).concat(list).slice(-50);
          this.renderAugList();
          R.Bus.emit('aug:generated', list);
        });
      }
      this.renderAugList();
    },

    renderAugList() {
      const box = document.getElementById('aug-list');
      if (!box) return;
      const list = R.State.augmented || [];
      if (!list.length) { box.innerHTML = '<span class="hint">尚未生成增广数据</span>'; return; }
      box.innerHTML = list.map((s, i) =>
        '<span class="aug-chip" title="点击载入"><b>' + R.Utils.escapeHtml(s.meta.sample) + '</b> · 噪声' + Math.round(s.meta.augmentation.noise) + '%' +
        ' <button type="button" class="aug-load" data-i="' + i + '">载入</button></span>'
      ).join('');
      box.querySelectorAll('.aug-load').forEach(btn => btn.addEventListener('click', () => {
        const spec = list[Number(btn.dataset.i)];
        R.Bus.emit(R.EVENTS.SIM_ACQUIRED, spec);
      }));
    }
  };

  R.register('Simulator', Simulator);
})(window.Raman);
