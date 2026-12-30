/* ============================================================
   main.js · 主流程编排（负责人 A 负责）
   ------------------------------------------------------------
   1. 初始化各模块
   2. 串起「执行去噪」：算法 → 指标 → 结果渲染 → 峰检测
   3. 记录实验历史（可复现快照）
   4. 参数预设的 URL 编码 / 解码（分享同一处理方案）
   5. 「多模型对比」入口
   ============================================================ */

(function (R) {
  'use strict';

  function setStatus(text, color) {
    const el = document.getElementById('system-status');
    if (!el) return;
    el.textContent = text;
    el.style.color = color || '';
  }

  function runPipeline() {
    if (!R.State.raw) {
      setStatus('请先输入信号', '#fbbf24');
      return;
    }
    setStatus('处理中…', '#22d3ee');
    setTimeout(async () => {
      const raw = R.State.raw;
      const model = R.State.model;
      const params = R.State.params;
      let explain;
      if (R.Model.explainAsync) {
        explain = await R.Model.explainAsync(raw, model, params);
      } else {
        explain = R.Model.explain(raw, model, params);
      }
      // 期间用户可能换了信号或模型：丢弃过期结果
      if (R.State.raw !== raw || R.State.model !== model) return;
      const result = R.makeSpectrum(raw.x, explain.y,
        Object.assign({}, raw.meta, { denoised: true, model: model, viaBackend: !!explain.viaBackend }));
      R.State.result = result;
      R.State.explain = explain;
      R.State.spectrumSpec = {
        model: model,
        params: Object.assign({}, params),
        acquisition: R.State.acquisition || null,
        modelName: (R.Model.getModels()[model] || {}).name
      };
      R.Bus.emit(R.EVENTS.RESULT_READY, { raw: raw, result: result, explain: explain });
      // 先让指标/峰检测跑完（RESULT_READY 同步派发），再写历史，保证历史里带 metrics 与峰数
      recordHistory();
      setStatus(explain.viaBackend ? '去噪完成（后端推理服务）' : '去噪完成', '#34d399');
    }, 30);
  }

  /* ---------- 实验记录 ---------- */
  function recordHistory() {
    if (!R.State.raw || !R.State.result) return;
    const entry = {
      time: R.Utils.now(),
      source: R.State.raw.meta && R.State.raw.meta.source || 'unknown',
      points: R.State.raw.x.length,
      model: R.State.model,
      modelName: (R.Model.getModels()[R.State.model] || {}).name || R.State.model,
      params: Object.assign({}, R.State.params),
      metrics: R.State.metrics ? Object.assign({}, R.State.metrics) : null,
      peaks: (R.State.peaks || []).length,
      match: (R.State.match || []).slice(0, 3).map(m => ({ name: m.name, score: m.score }))
    };
    if (!Array.isArray(R.State.history)) R.State.history = [];
    R.State.history.unshift(entry);
    if (R.State.history.length > 30) R.State.history.length = 30;
    if (R.Report && R.Report._saveHistory) R.Report._saveHistory();
    R.Bus.emit('history:updated', R.State.history);
  }

  /* ---------- 预设分享：把模型+参数编码进 #hash ---------- */
  function encodePreset() {
    const state = R.State.spectrumSpec || { model: R.State.model, params: R.State.params };
    const payload = { m: state.model || R.State.model, p: state.params || R.State.params };
    return R.Utils.b64encode(JSON.stringify(payload));
  }

  function decodePreset(hash) {
    try {
      if (!hash || hash.length < 4) return null;
      const obj = JSON.parse(R.Utils.b64decode(hash));
      if (!obj || !obj.m) return null;
      return { model: obj.m, params: obj.p || {} };
    } catch (e) { return null; }
  }

  function applyPreset(preset) {
    if (!preset || !(preset.model in R.Model.getModels())) return false;
    const radio = document.querySelector('input[name="denoise-model"][value="' + preset.model + '"]');
    if (radio && !radio.checked) {
      radio.checked = true;
      R.State.model = preset.model;
      R.Bus.emit(R.EVENTS.MODEL_CHANGED, {
        id: preset.model,
        name: R.Model.getModels()[preset.model].name,
        params: R.Model.getModels()[preset.model].params
      });
    }
    R.Params.apply(preset.model, preset.params);
    R.Bus.emit(R.EVENTS.PRESET_APPLIED, preset);
    return true;
  }

  function boot() {
    // 1. 各模块自初始化
    R.Simulator.init();
    R.Input.init();
    R.Model.init();
    R.Params.init();
    R.Output.init();
    R.AI.init();
    R.Report.init();
    R.Batch.init();
    if (R.LibraryCloud) R.LibraryCloud.init();
    R.Auth.init();

    // 2. 状态提示
    R.Bus.on(R.EVENTS.SIGNAL_READY, () => setStatus('信号已载入'));
    R.Bus.on(R.EVENTS.MODEL_CHANGED, p => setStatus('模型：' + p.name));
    R.Bus.on(R.EVENTS.PEAKS_READY, peaks => {
      if (peaks.length) setStatus('检测到 ' + peaks.length + ' 个特征峰');
    });
    R.Bus.on(R.EVENTS.RESULT_READY, () => { /* 由 Output/AI 各自渲染 */ });

    // 3. 执行去噪
    document.getElementById('run-btn').addEventListener('click', runPipeline);
    // 模型或参数变化后如果已有结果，允许自动重跑（可关闭）
    const auto = document.getElementById('auto-rerun');
    if (auto) {
      auto.addEventListener('change', () => {
        R.State.autoRerun = auto.checked;
        try { localStorage.setItem('raman_auto_rerun', auto.checked ? '1' : '0'); } catch (e) {}
      });
      try {
        const saved = localStorage.getItem('raman_auto_rerun');
        auto.checked = saved == null ? true : saved === '1';
        R.State.autoRerun = auto.checked;
      } catch (e) { auto.checked = true; R.State.autoRerun = true; }
    }
    ['model:changed', 'params:changed'].forEach(ev => {
      let t = null;
      R.Bus.on(ev, () => {
        if (!R.State.autoRerun || !R.State.raw || !R.State.result) return;
        clearTimeout(t);
        t = setTimeout(runPipeline, 120);
      });
    });

    // 4. 从 URL hash 读取预设
    const preset = decodePreset((location.hash || '').replace(/^#/, ''));
    if (preset) setTimeout(() => { if (applyPreset(preset)) setStatus('已应用分享的预设参数', '#22d3ee'); }, 60);

    // 5. 预设按钮
    const presetBtn = document.getElementById('share-preset-btn');
    if (presetBtn) {
      presetBtn.addEventListener('click', () => {
        const hash = encodePreset();
        const url = location.origin + location.pathname + location.search + '#' + hash;
        const box = document.getElementById('preset-url');
        if (box) {
          box.value = url;
          box.style.display = 'block';
        }
        try { history.replaceState(null, '', '#' + hash); } catch (e) {}
        if (R.Utils.copyText) {
          R.Utils.copyText(url).then(ok => setStatus(ok ? '预设链接已复制到剪贴板' : '预设链接已生成（见输入框）', '#34d399'));
        } else if (navigator.clipboard) {
          navigator.clipboard.writeText(url).then(() => setStatus('预设链接已复制到剪贴板', '#34d399'));
        }
      });
    }
    const restoreBtn = document.getElementById('apply-preset-btn');
    if (restoreBtn) {
      restoreBtn.addEventListener('click', () => {
        const box = document.getElementById('preset-url');
        if (!box || !box.value.trim()) return setStatus('请先粘贴预设链接', '#fbbf24');
        const m = /#([A-Za-z0-9_-]+)/.exec(box.value.trim());
        const preset2 = decodePreset(m ? m[1] : box.value.trim());
        if (preset2 && applyPreset(preset2)) setStatus('已应用预设参数', '#22d3ee');
        else setStatus('预设链接无法解析', '#fbbf24');
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window.Raman);
