/* ============================================================
   model-module.js · 模型选择（负责人 B 负责填充）
   ------------------------------------------------------------
   职责：维护模型清单、切换模型时通知参数模块、调用对应算法
   对外接口：Raman.Model.init()
   产出：Raman.EVENTS.MODEL_CHANGED { id, name }
   算法落地：在 Algorithms 中把占位函数替换成真实模型
   ============================================================ */

(function (R) {
  'use strict';

  /* B 在这里登记模型；参数模块据此渲染不同滑块 */
  const MODELS = {
    wavelet: { name: '小波阈值去噪', params: ['levels', 'threshold', 'wavelet'] },
    savgol:  { name: 'Savitzky-Golay 平滑', params: ['window', 'poly'] },
    median:  { name: '中值滤波', params: ['kernel'] },
    deep:    { name: '深度学习模型', params: ['strength'] }
  };

  /* ---------- 算法占位实现（B 替换为真实去噪模型；接口不变） ----------
     当前为可用的基础实现：先剔除宇宙尖峰，再做 9 点二次多项式
     Savitzky-Golay 平滑，能保留峰形并有效抑制白噪声。
  */
  const Algorithms = {
    wavelet(y, p) {
      const passes = R.Utils.clamp(Math.round((p.levels || 4) / 2), 1, 4) +
                     Math.round(((p.threshold || 50) / 100) * 2);
      let out = despike(y);
      for (let k = 0; k < passes; k++) out = sg9(out);
      return out;
    },
    savgol(y, p) {
      const passes = R.Utils.clamp(Math.round((p.window || 9) / 4), 1, 5);
      let out = despike(y);
      for (let k = 0; k < passes; k++) out = sg9(out);
      return out;
    },
    median(y, p) {
      const k = Math.max(3, Math.round(p.kernel || 5) | 1);
      return y.map((_, i) => medianAt(y, i, k));
    },
    deep(y, p) {
      const s = R.Utils.clamp((p.strength || 60) / 100, 0, 1);
      const base = despike(y);
      const sm = sg9(sg9(base));
      return y.map((v, i) => Math.abs(v - base[i]) > 400 ? sm[i] : v * (1 - s) + sm[i] * s);
    }
  };

  /* 9 点二次多项式 Savitzky-Golay 卷积核，保峰形效果优于移动平均 */
  function sg9(y) {
    const k = [-21, 14, 39, 54, 59, 54, 39, 14, -21], sum = 231, n = y.length;
    return y.map((_, i) => {
      let acc = 0;
      for (let j = -4; j <= 4; j++) acc += k[j + 4] * y[R.Utils.clamp(i + j, 0, n - 1)];
      return acc / sum;
    });
  }

  /* 剔除宇宙尖峰：与三点中值偏离过大则视为异常脉冲 */
  function despike(y) {
    const n = y.length;
    return y.map((v, i) => {
      const a = [y[Math.max(0, i - 1)], v, y[Math.min(n - 1, i + 1)]].sort((x, z) => x - z);
      return Math.abs(v - a[1]) > 400 ? a[1] : v;
    });
  }
  function medianAt(y, i, k) {
    const half = Math.floor(k / 2), arr = [];
    for (let j = Math.max(0, i - half); j <= Math.min(y.length - 1, i + half); j++) arr.push(y[j]);
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)];
  }

  const Model = {
    init() {
      document.querySelectorAll('input[name="denoise-model"]').forEach(radio => {
        radio.addEventListener('change', () => {
          R.State.model = radio.value;
          R.Bus.emit(R.EVENTS.MODEL_CHANGED, {
            id: radio.value,
            name: MODELS[radio.value].name,
            params: MODELS[radio.value].params
          });
        });
      });
    },

    run(spec, modelId, params) {
      const fn = Algorithms[modelId] || Algorithms.wavelet;
      const yOut = fn(spec.y, params || {});
      return R.makeSpectrum(spec.x, yOut,
        Object.assign({}, spec.meta, { denoised: true, model: modelId }));
    },

    getModels() { return MODELS; }
  };

  R.register('Model', Model);
})(window.Raman);
