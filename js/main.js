/* ============================================================
   main.js · 主流程编排（负责人 A 负责）
   ------------------------------------------------------------
   只做三件事：初始化各模块、串起"执行去噪"按钮、更新状态。
   不含任何具体算法或 I/O 逻辑——那些属于 B 和 C。
   ============================================================ */

(function (R) {
  'use strict';

  function setStatus(text, color) {
    const el = document.getElementById('system-status');
    if (!el) return;
    el.textContent = text;
    el.style.color = color || '';
  }

  function boot() {
    // 1. 各模块自初始化（顺序无强依赖，均通过事件总线通信）
    R.Simulator.init();
    R.Input.init();
    R.Model.init();
    R.Params.init();
    R.Output.init();
    R.AI.init();

    // 2. 状态提示
    R.Bus.on(R.EVENTS.SIGNAL_READY, () => setStatus('信号已载入'));
    R.Bus.on(R.EVENTS.MODEL_CHANGED, p => setStatus('模型：' + p.name));
    R.Bus.on(R.EVENTS.PEAKS_READY, peaks => {
      if (peaks.length) setStatus('检测到 ' + peaks.length + ' 个特征峰');
    });

    // 3. 执行去噪：A 只负责调用 B 的算法、把结果交给 C 渲染
    document.getElementById('run-btn').addEventListener('click', () => {
      if (!R.State.raw) {
        setStatus('请先输入信号', '#fbbf24');
        return;
      }
      setStatus('处理中…', '#22d3ee');
      // 让浏览器先刷新状态再计算
      setTimeout(() => {
        const result = R.Model.run(R.State.raw, R.State.model, R.State.params);
        R.State.result = result;
        R.Bus.emit(R.EVENTS.RESULT_READY, { raw: R.State.raw, result: result });
        setStatus('去噪完成', '#34d399');
      }, 30);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window.Raman);
