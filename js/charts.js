/* =========================================================
 * charts.js — 4河川ミニ折れ線グラフ（高DPI Canvas・外部ライブラリ不要）
 * フェーズ3仕様：
 *   - 河川名（観測所名）／現在水位＋トレンド矢印＋ステータス／基準水位表記
 *   - 直近12時間推移線＋下部グラデーション塗りつぶし
 *   - 氾濫危険（赤破線）・避難判断（橙破線）＋動的Y軸スケーリング
 *   - 右端に最新時刻ラベルと現在値ドット／欠測時エラー表示
 * ========================================================= */
(function (global) {
  'use strict';

  const LEVEL_LABEL = {
    normal: '平常',
    caution: '▲ 氾濫注意',
    evacuation: '▲ 避難判断',
    danger: '▲ 氾濫危険',
    error: '取得エラー',
  };

  const LEVEL_COLOR = {
    normal: '#38bdf8',
    caution: '#facc15',
    evacuation: '#fb923c',
    danger: '#ef4444',
    error: '#94a3b8',
  };

  /** 平常時の河川別アクセント色（見分けやすさ向上） */
  const NORMAL_RIVER_COLOR = {
    teragawa: '#38bdf8',
    asukagawa: '#34d399',
    sogagawa: '#60a5fa',
    yamatogawa: '#22d3ee',
  };

  const TREND_ARROW = { up: '↗', flat: '→', down: '↘' };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function hexToRgba(hex, alpha) {
    const h = hex.replace('#', '');
    const n = parseInt(h, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  }

  /** 高DPI Canvas に1河川分の折れ線グラフを描画 */
  function drawCanvas(canvas, st) {
    const box = canvas.parentElement;
    const w = Math.floor(box.clientWidth);
    const h = Math.floor(box.clientHeight);
    if (w < 24 || h < 20) return;

    const dpr = Math.min(global.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const hist = Array.isArray(st.history) ? st.history : [];
    if (st.level === 'error' || !hist.length) return;

    const vals = hist.map((p) => Number(p.value)).filter((v) => isFinite(v));
    if (!vals.length) return;

    const th = st.thresholds || {};
    const fs = Math.max(9.5, Math.min(12.5, h / 5.2));
    const padL = Math.round(fs * 2.2);
    const padR = 5;
    const padT = 6;
    const padB = Math.round(fs + 4);
    const iw = Math.max(12, w - padL - padR);
    const ih = Math.max(12, h - padT - padB);

    const minVal = Math.min.apply(null, vals);
    const maxVal = Math.max.apply(null, vals);

    // Y軸スケーリング：平常時でも必ず氾濫危険水位（danger）が枠内に収まるよう固定・調整
    const dangerRef = isFinite(th.danger) ? th.danger : maxVal;
    const yMin = Math.min(0, Math.floor((minVal - 0.15) * 10) / 10);
    const yMax = Math.max(dangerRef * 1.12, maxVal * 1.15, 1.0);

    const x = (i) => padL + (vals.length === 1 ? iw : (iw * i) / (vals.length - 1));
    const y = (v) => padT + ih - ((v - yMin) / (yMax - yMin)) * ih;

    // 警戒域の背景帯（スケール内に収まる場合）
    if (isFinite(th.danger) && th.danger <= yMax && th.danger >= yMin) {
      ctx.fillStyle = 'rgba(239, 68, 68, 0.12)';
      ctx.fillRect(padL, padT, iw, Math.max(0, y(th.danger) - padT));
    }
    if (isFinite(th.evacuation) && th.evacuation <= yMax && th.evacuation >= yMin) {
      const topY = isFinite(th.danger) && th.danger <= yMax ? y(th.danger) : padT;
      ctx.fillStyle = 'rgba(251, 146, 60, 0.09)';
      ctx.fillRect(padL, topY, iw, Math.max(0, y(th.evacuation) - topY));
    }

    // ベースライン・横グリッド
    ctx.strokeStyle = '#243e5c';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, padT + ih);
    ctx.lineTo(padL + iw, padT + ih);
    ctx.stroke();

    // Y軸ラベル
    ctx.font = `${fs}px "Noto Sans JP", system-ui, sans-serif`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#6f89a6';
    ctx.fillText(yMin.toFixed(1), padL - 3, padT + ih);

    // 基準水位破線（氾濫危険: 赤 / 避難判断: 橙）を常時描画
    let dangerY = null;
    const drawRefLine = (val, color, tag, skipLabelNearY) => {
      if (!isFinite(val) || val < yMin || val > yMax) return null;
      const yy = y(val);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(padL, yy);
      ctx.lineTo(padL + iw, yy);
      ctx.stroke();
      ctx.restore();
      if (skipLabelNearY === null || Math.abs(yy - skipLabelNearY) >= fs) {
        ctx.fillStyle = color;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(val.toFixed(1), padL - 2, yy);
      }
      if (tag) {
        ctx.save();
        ctx.font = `bold ${Math.max(8, fs - 1.5)}px "Noto Sans JP", system-ui, sans-serif`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = color;
        ctx.fillText(tag, padL + iw - 2, Math.max(padT + fs, yy - 2));
        ctx.restore();
      }
      return yy;
    };
    dangerY = drawRefLine(th.danger, '#ef4444', '危険', null);
    drawRefLine(th.evacuation, '#fb923c', '', dangerY);

    // ライン色（平常時は河川別、警戒時はレベル色）
    const lineColor = st.level === 'normal'
      ? (NORMAL_RIVER_COLOR[st.river_id] || LEVEL_COLOR.normal)
      : (LEVEL_COLOR[st.level] || LEVEL_COLOR.normal);

    // 下部グラデーション塗りつぶし
    const grad = ctx.createLinearGradient(0, padT, 0, padT + ih);
    grad.addColorStop(0, hexToRgba(lineColor, 0.32));
    grad.addColorStop(1, hexToRgba(lineColor, 0.02));
    ctx.beginPath();
    ctx.moveTo(x(0), padT + ih);
    vals.forEach((v, i) => ctx.lineTo(x(i), y(v)));
    ctx.lineTo(x(vals.length - 1), padT + ih);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // 折れ線本体
    ctx.beginPath();
    vals.forEach((v, i) => (i === 0 ? ctx.moveTo(x(i), y(v)) : ctx.lineTo(x(i), y(v))));
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    // 現在値ドット
    const lx = x(vals.length - 1);
    const ly = y(vals[vals.length - 1]);
    ctx.beginPath();
    ctx.arc(lx, ly, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = lineColor;
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();

    // X軸時刻ラベル（左端＝最古時刻、右端＝最新時刻、重ならないよう幅・表記を自動調整）
    let startTime = hist[0].time || '-12h';
    let latestTime = hist[hist.length - 1].time || '現在';
    let xFs = Math.max(8.5, Math.min(11, fs));
    ctx.font = `700 ${xFs}px "Noto Sans JP", system-ui, sans-serif`;
    while (xFs > 6.5 && (ctx.measureText(startTime).width + ctx.measureText(latestTime).width + 6 > iw)) {
      xFs -= 0.5;
      ctx.font = `700 ${xFs}px "Noto Sans JP", system-ui, sans-serif`;
    }
    if (ctx.measureText(startTime).width + ctx.measureText(latestTime).width + 6 > iw) {
      startTime = startTime.slice(0, 2) + '時';
      latestTime = latestTime.slice(0, 2) + '時';
    }
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = '#94adc9';
    ctx.textAlign = 'left';
    ctx.fillText(startTime, padL, h - 1);
    ctx.fillStyle = '#dce8f5';
    ctx.textAlign = 'right';
    ctx.fillText(latestTime, padL + iw, h - 1);
  }

  const MonitorCharts = {
    LEVEL_LABEL, LEVEL_COLOR, TREND_ARROW,

    /** 2×2グリッドを生成し、各高DPI Canvas を描画 */
    renderRivers(container, stations) {
      if (!container) return;
      const list = Array.isArray(stations) ? stations : [];
      container.innerHTML = list.map((st) => {
        const lv = st.level || 'normal';
        const isErr = lv === 'error' || !Array.isArray(st.history) || !st.history.length;
        const th = st.thresholds || {};
        const valColor = lv === 'normal'
          ? (NORMAL_RIVER_COLOR[st.river_id] || LEVEL_COLOR.normal)
          : (LEVEL_COLOR[lv] || LEVEL_COLOR.normal);
        const arrow = TREND_ARROW[st.trend] || '→';
        const valHtml = isErr
          ? '<span class="rc-val st-muted">--<small>m</small></span>'
          : `<span class="rc-val" style="color:${valColor}">${Number(st.current_m).toFixed(2)}<small>m</small></span><span class="rc-trend t-${esc(st.trend || 'flat')}">${arrow}</span>`;
        const dangerStr = isFinite(th.danger) ? `${Number(th.danger).toFixed(2)}m` : '--';
        const evacStr = isFinite(th.evacuation) ? `${Number(th.evacuation).toFixed(2)}m` : '--';

        return `<a class="rc s-${esc(lv)}" data-link="river" target="_blank" rel="noopener noreferrer" data-id="${esc(st.river_id)}">
          <div class="rc-head">
            <span class="rc-name">${esc(st.river_name)}<small>（${esc(st.station_name)}）</small></span>
            <span class="rc-status s-${esc(lv)}">${LEVEL_LABEL[lv] || esc(lv)}</span>
          </div>
          <div class="rc-metrics">${valHtml}</div>
          <div class="rc-thresh">危険 ${dangerStr} ｜ 避難 ${evacStr}</div>
          <div class="rc-chart">${isErr ? '<div class="rc-err">取得エラー（公式で確認）</div>' : '<canvas></canvas>'}</div>
        </a>`;
      }).join('');

      this._stations = list;
      this._container = container;
      this.redraw();
    },

    /** リサイズ時は Canvas のみ再描画 */
    redraw() {
      if (!this._container || !this._stations) return;
      const cells = this._container.querySelectorAll('.rc');
      cells.forEach((cell, i) => {
        const canvas = cell.querySelector('canvas');
        const st = this._stations[i];
        if (canvas && st) drawCanvas(canvas, st);
      });
    },
  };

  global.MonitorCharts = MonitorCharts;
})(window);
