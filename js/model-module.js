/* ============================================================
   model-module.js · 模型选择（负责人 B 负责填充）
   ------------------------------------------------------------
   职责：维护模型清单、切换模型时通知参数模块、调用对应算法
   对外接口：Raman.Model.init()
   产出：Raman.EVENTS.MODEL_CHANGED { id, name }
   算法落地：真实算法在 js/filter-lab.js（B 可继续迭代）
   ============================================================ */

(function (R) {
  'use strict';

  /* B 在这里登记模型；参数模块据此渲染不同滑块 */
  const MODELS = {
    wavelet: { name: '小波阈值去噪', params: ['levels', 'threshold'] },
    savgol:  { name: 'Savitzky-Golay 平滑', params: ['window', 'poly'] },
    median:  { name: '中值滤波', params: ['kernel'] },
    deep:    { name: '深度学习模型', params: ['strength'] }
  };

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
      const yOut = R.Filters.run(modelId, spec.y, params || {});
      return R.makeSpectrum(spec.x, yOut,
        Object.assign({}, spec.meta, { denoised: true, model: modelId }));
    },

    /* 返回算法可解释中间量（小波各级细节 / 残差），供可视化 */
    explain(spec, modelId, params) {
      const yOut = R.Filters.run(modelId, spec.y, params || {});
      const residual = { x: spec.x, y: spec.y.map((v, i) => v - yOut[i]) };
      let decomposition = null;
      if ((modelId || 'wavelet') === 'wavelet') {
        try { decomposition = R.Filters.waveletDecompose(spec.y, params || {}); } catch (e) { decomposition = null; }
      }
      return { y: yOut, residual, decomposition };
    },

    /* 全部模型跑一遍 → 多模型对比 */
    compareAll(spec, currentModel, allParams) {
      const out = [];
      Object.keys(MODELS).forEach(id => {
        const params = (allParams && allParams[id]) || (id === currentModel ? R.State.params : (R.Params.getDefaults ? R.Params.getDefaults(id) : {}));
        const den = this.run(spec, id, params);
        const metrics = R.Metrics ? R.Metrics.compute(spec, den) : null;
        out.push({
          id, name: MODELS[id].name, params: Object.assign({}, params),
          spectrum: den, metrics
        });
      });
      return out;
    },

    getModels() { return MODELS; }
  };

  R.register('Model', Model);
})(window.Raman);
