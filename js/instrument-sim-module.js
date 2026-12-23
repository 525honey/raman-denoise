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
        const spec = this.generate(p);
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

    /* 生成模拟光谱：真实峰 + 荧光背景 + 白噪声 + 宇宙尖峰 */
    generate(p) {
      const n = 600, x = [], y = [];
      const peaks = SAMPLES[p.sample].peaks;
      const fluoScale = LASER_FLUORESCENCE[p.laser] || 0.5;
      const powerFactor = 0.3 + p.power / 70;
      const sigma = (p.noise / 100) * 75 * Math.sqrt(powerFactor) /
                    Math.sqrt(Math.max(0.1, p.integration) * Math.max(1, p.accumulations));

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

      return R.makeSpectrum(x, y, {
        source: 'sim:' + p.sample,
        simulated: true,
        laser: p.laser,
        sample: SAMPLES[p.sample].name,
        power: p.power,
        integration: p.integration,
        accumulations: p.accumulations,
        noiseLevel: p.noise
      });
    }
  };

  R.register('Simulator', Simulator);
})(window.Raman);
