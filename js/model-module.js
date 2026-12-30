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

  /* 后端去噪插槽：DENOISE_API_URL 已配置且模型为 deep 时，优先走后端推理服务；
     服务不可用/超时 1.5s 时自动回退本地占位实现，不阻塞页面。 */
  let backendState = null; // { configured, checked }

  async function tryBackendDenoise(spec, modelId, params) {
    if (modelId !== 'deep' || typeof fetch !== 'function') return null;
    if (backendState && backendState.configured === false) return null;
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 1500) : null;
      const resp = await fetch('/api/denoise', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId, y: spec.y, params: params || {} }),
        signal: ctrl ? ctrl.signal : undefined
      });
      if (timer) clearTimeout(timer);
      backendState = { configured: true, checked: true };
      if (!resp.ok) return null;
      const data = await resp.json();
      if (!data || !data.ok || !Array.isArray(data.y) || data.y.length !== spec.y.length) return null;
      return data.y;
    } catch (e) {
      backendState = { configured: false, checked: true };
      return null;
    }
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
      const yOut = R.Filters.run(modelId, spec.y, params || {});
      return R.makeSpectrum(spec.x, yOut,
        Object.assign({}, spec.meta, { denoised: true, model: modelId }));
    },

    /* 返回算法可解释中间量（小波各级细节 / 残差），供可视化；deep 模型优先尝试后端插槽 */
    explain(spec, modelId, params) {
      let yOut = R.Filters.run(modelId, spec.y, params || {});
      const residual = { x: spec.x, y: spec.y.map((v, i) => v - yOut[i]) };
      let decomposition = null;
      if ((modelId || 'wavelet') === 'wavelet') {
        try { decomposition = R.Filters.waveletDecompose(spec.y, params || {}); } catch (e) { decomposition = null; }
      }
      return { y: yOut, residual, decomposition };
    },

    /* 异步版 explain：deep 模型先尝试后端 /api/denoise（配置了 DENOISE_API_URL 时），失败回退本地 */
    async explainAsync(spec, modelId, params) {
      if (modelId === 'deep') {
        const yOut = await tryBackendDenoise(spec, modelId, params);
        if (yOut) {
          return { y: yOut, residual: { x: spec.x, y: spec.y.map((v, i) => v - yOut[i]) }, decomposition: null, viaBackend: true };
        }
      }
      const res = this.explain(spec, modelId, params);
      res.viaBackend = false;
      return res;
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
