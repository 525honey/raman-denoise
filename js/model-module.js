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

  /* ---------- 算法占位实现（B 替换为真实去噪模型） ---------- */
  const Algorithms = {
    wavelet(y, p) {
      // 占位：简单移动平均，B 应换成真正的 wavelet denoise
      return smooth(y, Math.max(2, Math.round(p.levels || 4)));
    },
    savgol(y, p) {
      return smooth(y, Math.max(2, Math.round(p.window || 5)));
    },
    median(y, p) {
      const k = Math.max(3, Math.round(p.kernel || 3) | 1);
      return y.map((_, i) => medianAt(y, i, k));
    },
    deep(y, p) {
      const s = R.Utils.clamp((p.strength || 50) / 100, 0, 1);
      const sm = smooth(y, 5);
      return y.map((v, i) => v * (1 - s) + sm[i] * s);
    }
  };

  function smooth(y, w) {
    return y.map((_, i) => {
      let sum = 0, c = 0;
      for (let j = Math.max(0, i - w); j <= Math.min(y.length - 1, i + w); j++) { sum += y[j]; c++; }
      return sum / c;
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
