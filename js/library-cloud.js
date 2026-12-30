/* ============================================================
   library-cloud.js · 云端谱库检索（负责人 A）
   ------------------------------------------------------------
   服务端配置 LIBRARY_API_URL 后，点「云端谱库检索」把峰表发到
   /api/library/search，由后端转发到外部谱库服务（如自建 RRUFF 镜像）。
   返回 { results:[{name, formula, score, coverage, meanErr}] }。
   未配置 / 失败时：提示并回退到内置谱库。
   ============================================================ */

(function (R) {
  'use strict';

  const LibraryCloud = {
    init() {
      this.btn = document.getElementById('cloud-lib-btn');
      this.status = document.getElementById('cloud-lib-status');
      this.tableBody = document.getElementById('match-table-body');
      if (this.btn) this.btn.addEventListener('click', () => this.search());
    },

    async search() {
      const peaks = R.State.peaks || [];
      if (!peaks.length) { this.setStatus('请先执行去噪并检测峰', 'warn'); return; }
      this.btn.disabled = true;
      this.setStatus('正在检索云端谱库…', '');
      try {
        const resp = await fetch('/api/library/search', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ peaks: peaks.map(p => ({ x: p.x, y: p.y, fwhm: p.fwhm })), limit: 5 })
        });
        const data = await resp.json();
        if (!data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
        const list = (data.results || []).slice(0, 5).map(r => ({
          name: r.name || r.material || '未知',
          formula: r.formula || '',
          score: Math.round(r.score == null ? 0 : r.score),
          coverage: Math.round(r.coverage == null ? 0 : r.coverage),
          meanErr: r.meanErr == null ? null : Math.round(r.meanErr * 10) / 10,
          source: 'cloud'
        }));
        if (!list.length) { this.setStatus('云端谱库未返回候选，回退内置谱库', 'warn'); return; }
        this.renderTable(list);
        this.setStatus('云端谱库检索完成：' + list.length + ' 条候选（来源：云端）', 'ok');
        R.State.match = list;
      } catch (e) {
        this.setStatus('云端检索不可用（' + e.message + '），继续使用内置谱库', 'warn');
      } finally { this.btn.disabled = false; }
    },

    renderTable(list) {
      const body = this.tableBody;
      if (!body) return;
      body.innerHTML = list.map((m, i) =>
        '<tr>' +
        '<td class="mono">' + (i + 1) + '</td>' +
        '<td><strong>' + R.Utils.escapeHtml(m.name) + '</strong> <small class="mono">' + R.Utils.escapeHtml(m.formula || '') + '</small></td>' +
        '<td class="mono">' + m.score + '<span class="match-bar"><i style="width:' + Math.max(0, Math.min(100, m.score)) + '%"></i></span></td>' +
        '<td class="mono">' + m.coverage + '%</td>' +
        '<td class="mono">' + (m.meanErr == null ? '—' : m.meanErr + ' cm⁻¹') + '</td>' +
        '<td class="mono">云端</td>' +
        '</tr>'
      ).join('');
      const sum = document.getElementById('match-summary');
      if (sum) {
        const best = list[0];
        sum.innerHTML = '<strong>' + R.Utils.escapeHtml(best.name) + '</strong> 匹配度 <b class="mono">' + best.score +
          '</b> 分 <span class="hint">· 云端谱库返回</span>';
      }
    },

    setStatus(text, kind) {
      if (!this.status) return;
      this.status.textContent = text;
      this.status.className = 'hint' + (kind ? ' cloud-lib-' + kind : '');
    }
  };

  R.register('LibraryCloud', LibraryCloud);
})(window.Raman);
