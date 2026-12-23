/* =========================================================
 * app.js — UIレンダリング / リアルタイムAPI統合 / 時計 / Battery API
 *          深夜自動リロード / デモ切替 / モーダル制御 / SW登録
 * ※ 音声・アラーム再生機能は実装しない（視覚表示専用）
 * ========================================================= */
(function () {
  'use strict';

  const C = window.MonitorConfig;
  const M = window.MonitorMaps;
  const CH = window.MonitorCharts;
  const MD = window.MockData;
  const RT = window.RealtimeMonitor;

  /* ---------------- 状態 ---------------- */
  const params = new URLSearchParams(location.search);
  const hasDemo = params.has('demo');
  const demoParam = (params.get('demo') || '').toLowerCase();
  const isDemo = hasDemo && MD.SCENARIOS.includes(demoParam);
  const scenario = isDemo ? demoParam : 'normal';

  const state = {
    data: null,
    tab: 'river',
    radarLatest: null,       // RainViewer 最新1フレーム（静止表示）
    countdown: C.APP.refreshIntervalSec,
    battery: null,           // { charging, level } | null（非対応）
    alertIdx: 0,
    outageIdx: 0,
    outageTimer: null,
    mapsReady: false,
    kmoniMode: 'p2p',
    kmoniImageUrl: null,
    quakePriorityUntil: 0,   // 地震優先表示の終了時刻（ms）
    lastAutoQuakeId: null,
  };

  let realtime = null;

  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, '0');
  const WD = ['日', '月', '火', '水', '木', '金', '土'];
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ---------------- リンク適用（タップ遷移） ---------------- */
  function linkUrl(key) {
    if (key === 'adsb') {
      const c = C.getApiCoords(); // 外部サイトへ渡す座標は丸め設定に従う
      return `${C.LINKS.adsb}?lat=${c.lat}&lon=${c.lon}&zoom=10`;
    }
    return C.LINKS[key];
  }
  function applyLinks(root) {
    (root || document).querySelectorAll('[data-link]').forEach((a) => {
      const u = linkUrl(a.dataset.link);
      if (!u) return;
      a.href = u;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    });
  }

  /** 河川配列の取得ヘルパー（新旧スキーマ両対応） */
  function getRiverStations(d) {
    if (!d || !d.rivers) return [];
    return Array.isArray(d.rivers.stations) ? d.rivers.stations : (Array.isArray(d.rivers) ? d.rivers : []);
  }

  function riverAlertSummary(stations) {
    const danger = stations.filter((s) => s.level === 'danger');
    const evac = stations.filter((s) => s.level === 'evacuation');
    if (danger.length) {
      return {
        level: 'danger',
        text: `▲ 【氾濫危険】${danger.map((s) => s.river_name).join('・')} 氾濫危険水位超過`,
      };
    }
    if (evac.length) {
      return {
        level: 'evacuation',
        text: `▲ 【避難判断】${evac.map((s) => s.river_name).join('・')} 避難判断水位超過`,
      };
    }
    return null;
  }

  /* ---------------- 警戒レベル統合判定 ---------------- */
  function rebuildLiveAlerts() {
    if (isDemo || !state.data) return;
    const d = state.data;
    const alerts = [];
    if (d.eew && d.eew.state !== 'none') {
      alerts.push({
        level: d.eew.state === 'warning' ? 'eew' : 'advisory',
        text: `【緊急地震速報】${d.eew.text}`,
        link: 'jmaEew',
      });
    }
    if (d.tsunami && d.tsunami.state !== 'none') {
      alerts.push({
        level: d.tsunami.state === 'advisory' ? 'advisory' : 'tsunami',
        text: d.tsunami.alertText || `【津波予報】${d.tsunami.text}`,
        link: 'jmaTsunami',
      });
    }
    const rAlert = riverAlertSummary(getRiverStations(d));
    if (rAlert) {
      alerts.push({
        level: rAlert.level === 'danger' ? 'warning' : 'advisory',
        text: rAlert.text,
        link: 'river',
      });
    }
    const warns = (d.weather && d.weather.warnings) || [];
    const specials = warns.filter((w) => w.level === 'special');
    const warnings = warns.filter((w) => w.level === 'warning');
    if (specials.length) {
      alerts.push({
        level: 'special',
        text: `【特別警報】${C.APP.areaName}に${specials.map((w) => w.name).join('・')}発表中 ― 命を守る行動を`,
        link: 'jmaWarning',
      });
    }
    if (warnings.length) {
      alerts.push({
        level: 'warning',
        text: `【気象警報】${C.APP.areaName}に${warnings.map((w) => w.name).join('・')}発表中`,
        link: 'jmaWarning',
      });
    }
    if (d.fire && d.fire.outage && d.fire.outage.state === 'outage') {
      alerts.push({
        level: 'warning',
        text: `【停電情報】${d.fire.outage.area || '奈良県内'}：${d.fire.outage.text}`,
        link: 'kanden',
      });
    }
    const stoppedLines = (d.traffic || []).filter((t) => t.state === 'stop');
    if (stoppedLines.length >= 2) {
      alerts.push({
        level: 'warning',
        text: `【交通障害】${stoppedLines.slice(0, 3).map((t) => t.name).join('・')}ほか ${stoppedLines.length}路線で運転見合わせ・通行止`,
        link: 'kintetsu',
      });
    }
    d.alerts = alerts;
  }

  function computeLevel(d) {
    const rank = { normal: 0, warning: 1, critical: 2 };
    const stations = getRiverStations(d);
    const stoppedLines = (d.traffic || []).filter((t) => t.state === 'stop').length;
    let lv = isDemo ? (rank[d.level] || 0) : 0;
    if (d.eew.state === 'warning' || ['warning', 'major'].includes(d.tsunami.state)) lv = 2;
    if (d.weather.warnings.some((w) => w.level === 'special')) lv = 2;
    if (stations.some((r) => r.level === 'danger')) lv = 2;
    if (lv < 1 && (d.eew.state === 'forecast' || d.tsunami.state === 'advisory'
      || d.weather.warnings.some((w) => w.level === 'warning')
      || stations.some((r) => r.level === 'evacuation')
      || (d.fire && d.fire.outage && d.fire.outage.state === 'outage')
      || stoppedLines >= 2)) lv = 1;
    return ['normal', 'warning', 'critical'][lv];
  }

  /** 警報（注意報を除く）発令中か：深夜自動リロードのスキップ判定に使用 */
  function isAlertActive() {
    const d = state.data;
    return !!d && (computeLevel(d) !== 'normal' || d.alerts.some((a) => a.level !== 'advisory'));
  }

  function setCardAlert(id, lv) {
    const el = $(id);
    el.classList.toggle('alert-warn', lv === 'warn');
    el.classList.toggle('alert-danger', lv === 'danger');
  }

  /* ---------------- ① 最上部バー ---------------- */
  function renderTopbar() {
    const d = state.data;
    const lv = computeLevel(d);
    document.body.className = `level-${lv}`;
    $('statusLamp').className = `lamp lamp-big ${lv === 'critical' ? 'lamp-danger' : lv === 'warning' ? 'lamp-warn' : 'lamp-ok'}`;
    renderTopMessage();
  }
  function renderTopMessage() {
    const d = state.data;
    const box = $('tbMessage');
    if (!d.alerts.length) {
      box.innerHTML = '';
      return;
    }
    const a = d.alerts[state.alertIdx % d.alerts.length];
    const cls = a.level === 'advisory' ? 'warn' : a.level === 'special' ? 'special' : 'danger';
    const count = d.alerts.length > 1 ? ` <small>(${(state.alertIdx % d.alerts.length) + 1}/${d.alerts.length})</small>` : '';
    box.innerHTML = `<a class="tb-alert ${cls}" data-link="${esc(a.link)}"><span>⚠</span><span class="tb-alert-text">${esc(a.text)}</span>${count}</a>`;
    applyLinks(box);
  }

  function renderClock(now) {
    const dayIdx = now.getDay();
    const wd = WD[dayIdx];
    $('clockText').textContent = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} (${wd}) ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const dcDate = $('wxClockDate');
    const dcTime = $('wxClockTime');
    if (dcDate) {
      const wdCls = dayIdx === 0 ? 'sun' : (dayIdx === 6 ? 'sat' : '');
      dcDate.innerHTML = `${pad(now.getMonth() + 1)}/${pad(now.getDate())} <span class="dc-wd ${wdCls}">(${wd})</span>`;
    }
    if (dcTime) dcTime.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const h = (now.getHours() % 12) * 30 + now.getMinutes() * 0.5;
    const m = now.getMinutes() * 6 + now.getSeconds() * 0.1;
    const s = now.getSeconds() * 6;
    const svg = $('analogClock');
    if (!svg.dataset.built) {
      let ticks = '';
      for (let i = 0; i < 60; i++) {
        const big = i % 5 === 0;
        ticks += `<line x1="50" y1="${big ? 6 : 7.5}" x2="50" y2="${big ? 13 : 10}" stroke="${big ? '#e8f1fb' : '#4f6b8a'}" stroke-width="${big ? 2.2 : 1}" transform="rotate(${i * 6} 50 50)"/>`;
      }
      svg.innerHTML = `<circle cx="50" cy="50" r="47" fill="#0a1828" stroke="#2a4a6e" stroke-width="2"/>${ticks}
        <line id="hHand" x1="50" y1="53" x2="50" y2="27" stroke="#e8f1fb" stroke-width="4.5" stroke-linecap="round"/>
        <line id="mHand" x1="50" y1="55" x2="50" y2="15" stroke="#a9d4ff" stroke-width="3" stroke-linecap="round"/>
        <line id="sHand" x1="50" y1="58" x2="50" y2="12" stroke="#ff5a5a" stroke-width="1.2" stroke-linecap="round"/>
        <circle cx="50" cy="50" r="3" fill="#ff5a5a"/>`;
      svg.dataset.built = '1';
    }
    $('hHand').setAttribute('transform', `rotate(${h} 50 50)`);
    $('mHand').setAttribute('transform', `rotate(${m} 50 50)`);
    $('sHand').setAttribute('transform', `rotate(${s} 50 50)`);
  }

  function renderNet() {
    const on = navigator.onLine;
    const el = $('netStatus');
    el.textContent = on ? '● オンライン' : '✕ オフライン';
    el.className = `tb-chip ${on ? 'chip-ok' : 'chip-danger'}`;
    renderOverall();
  }

  function renderBattery() {
    const el = $('batStatus');
    const b = (state.data && state.data.power) || state.battery;
    if (!b) { el.textContent = '🔌 給電：不明'; el.className = 'tb-chip'; return; }
    const pct = Math.round(b.level * 100);
    if (b.charging) {
      el.textContent = `🔌 給電中 ${pct}%`;
      el.className = 'tb-chip chip-ok';
    } else {
      el.textContent = `🔋 外部電源断 ${pct}%`;
      el.className = `tb-chip ${pct <= 30 ? 'chip-danger' : 'chip-warn'}`;
    }
  }

  async function initBattery() {
    if (!navigator.getBattery) { renderBattery(); return; }
    try {
      const bat = await navigator.getBattery();
      const upd = () => { state.battery = { charging: bat.charging, level: bat.level }; renderBattery(); };
      ['chargingchange', 'levelchange'].forEach((ev) => bat.addEventListener(ev, upd));
      upd();
    } catch (e) { renderBattery(); }
  }

  /* ---------------- 左列：EEW・強震モニタ ---------------- */
  function intBadge(int) {
    const c = M.INT_COLORS[int] || '#888';
    return `<span class="int-badge" style="--c:${c}">${esc(int)}</span>`;
  }

  function renderEew() {
    const d = state.data;
    const b = $('eewBanner');
    b.textContent = d.eew.text;
    b.className = `eew-banner ${d.eew.state === 'warning' ? 'banner-danger' : d.eew.state === 'forecast' ? 'banner-warn' : 'banner-ok'}`;
    b.dataset.link = d.eew.state === 'none' ? 'jmaQuake' : 'jmaEew';

    const ts = d.tsunami;
    $('tsunamiStatus').innerHTML = ts.state === 'none'
      ? `<span class="st-ok">${esc(ts.text)}</span>`
      : `<a data-link="jmaTsunami"><span class="dd-badge ${ts.state === 'advisory' ? 'warn' : ts.state === 'major' ? 'special' : 'danger'}">${esc(ts.text)}</span></a>`;

    const ln = d.eewLine;
    if (ln.state === 'connected') {
      $('eewLine').innerHTML = `<span class="st-ok">● ${esc(ln.text)}</span>`;
    } else if (ln.state === 'reconnecting') {
      $('eewLine').innerHTML = `<span class="st-warn">● ${esc(ln.text)}</span>`;
    } else {
      $('eewLine').innerHTML = `<span class="dd-badge danger">● ${esc(ln.text)}</span>`;
    }

    $('monitorStatus').innerHTML = `<span class="${d.monitor.state === 'ok' ? 'st-ok' : 'st-danger'}">${esc(d.monitor.text)}</span>`;
    $('maxIntensity').innerHTML = d.eew.maxIntensity
      ? `<span class="dd-badge danger">震度${esc(d.eew.maxIntensity)}</span>`
      : '<span class="st-muted">―（予測なし）</span>';
    updateEewOverlay(d.eew);

    $('quakeList').innerHTML = d.quakes.slice(0, 3).map((q) => {
      const magStr = q.magText || `M${Number(q.mag).toFixed(1)}`;
      const depStr = q.depthText || `深さ${q.depth}km`;
      return `<li><a data-link="jmaQuake">
        ${intBadge(q.maxInt)}
        <span class="quake-meta">
          <span class="q1">${esc(q.place)}</span>
          <span class="q2">${esc(q.date ? q.date + ' ' : '')}${esc(q.time)} ・ ${esc(magStr)} ・ ${esc(depStr)}</span>
        </span>
      </a></li>`;
    }).join('');

    const eewAlert = (d.eew.state === 'warning' || ts.state === 'warning' || ts.state === 'major')
      ? 'danger'
      : (d.eew.state === 'forecast' || ts.state === 'advisory') ? 'warn' : null;
    setCardAlert('cardEew', eewAlert);

    const kmoniPayload = Object.assign({}, d.kmoni, {
      mode: isDemo ? 'p2p' : state.kmoniMode,
      imageUrl: isDemo ? null : state.kmoniImageUrl,
      showWaves: d.eew.state === 'warning' || (isDemo && (scenario === 'quake' || scenario === 'tsunami')),
      caption: isDemo
        ? 'リアルタイム強震モニタ（デモ表示）'
        : (state.kmoniMode === 'image' ? 'リアルタイム強震モニタ（NIED）' : '強震モニタ（P2P地震情報・自動フォールバック）'),
    });
    M.renderKmoni(kmoniPayload);
    applyLinks($('cardEew'));
  }

  /* ---------------- 左列：河川・震度 ---------------- */
  function renderRiverCard() {
    const d = state.data;
    const stations = getRiverStations(d);
    document.querySelectorAll('#cardRiver .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === state.tab));
    $('riverUpdateType').textContent = state.tab === 'river'
      ? d.riverUpdate
      : (isDemo ? '気象庁 震度情報（ダミー）' : 'P2P地震情報（リアルタイム）');

    const rAlert = riverAlertSummary(stations);
    const banner = $('riverAlertBanner');
    if (rAlert) { banner.textContent = rAlert.text; banner.classList.remove('hidden'); }
    else banner.classList.add('hidden');

    const isRiver = state.tab === 'river';
    $('riverLegend').innerHTML = isRiver
      ? '<span>河川水位｜</span><span><i style="--c:var(--river-normal)"></i>平常</span><span><i style="--c:var(--river-caution)"></i>注意</span><span><i style="--c:var(--river-evac)"></i>避難判断</span><span><i style="--c:var(--river-danger)"></i>危険</span>'
      : ['1', '2', '3', '4', '5弱', '5強', '6弱', '6強', '7'].map((k) => `<span><i style="--c:${M.INT_COLORS[k]};width:.6rem;height:.6rem"></i>${k}</span>`).join('');
    $('riverCharts').classList.toggle('hidden', !isRiver);
    $('quakeIntensityPanel').classList.toggle('hidden', isRiver);
    if (isRiver) {
      CH.renderRivers($('riverCharts'), stations);
    } else {
      const qi = d.quakeIntensity || { title: '地震情報なし', points: [] };
      $('quakeIntensityPanel').innerHTML = `
        <a class="qi-head" data-link="jmaQuake">${esc(qi.title)}<small>各地の震度（抜粋）</small></a>
        <ul class="qi-list">${(qi.points || []).map((p) => `<li>${intBadge(p.int)}<span>${esc(p.name)}</span></li>`).join('') || '<li class="st-muted">観測データなし</li>'}</ul>`;
    }
    const worst = stations.reduce((a, r) => Math.max(a, ['normal', 'caution', 'evacuation', 'danger'].indexOf(r.level)), 0);
    setCardAlert('cardRiver', worst >= 3 ? 'danger' : worst >= 2 ? 'warn' : null);
    M.renderRiver(stations, state.tab, d.quakeIntensity);
    applyLinks($('cardRiver'));
  }

  /* ---------------- 中央列：天気 ---------------- */
  /* ---------------- 自宅対象 EEW 全画面オーバーレイ & 音声読み上げ ---------------- */
  const dismissedEewIds = new Set();
  let eewOverlayState = null;

  function speakEew(text, interrupt) {
    if (!C.get().eewVoice) return;
    if (!('speechSynthesis' in global)) return;
    try {
      if (interrupt) global.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'ja-JP';
      u.rate = 1.08;
      u.pitch = 1.05;
      global.speechSynthesis.speak(u);
    } catch (e) {
      // 音声非対応・自動再生ブロック時は視覚表示のみ継続
    }
  }

  function updateEewVoiceButton() {
    const btn = $('eewVoiceToggle');
    if (!btn) return;
    const on = C.get().eewVoice;
    btn.textContent = on ? '🔊 音声 ON' : '🔇 音声 OFF';
  }

  function closeEewOverlay(dismiss) {
    const ov = $('eewOverlay');
    if (ov) ov.classList.add('hidden');
    if (eewOverlayState) {
      if (eewOverlayState.timer) clearInterval(eewOverlayState.timer);
      if (dismiss && eewOverlayState.id) dismissedEewIds.add(eewOverlayState.id);
      eewOverlayState = null;
    }
    try { if ('speechSynthesis' in global) global.speechSynthesis.cancel(); } catch (e) { /* noop */ }
  }

  function renderEewOverlayTick() {
    if (!eewOverlayState) return;
    const cdEl = $('eewOvCountdown');
    if (!cdEl) return;
    const sec = eewOverlayState.remainingSec;
    if (sec <= 0) {
      cdEl.textContent = '到達';
      cdEl.classList.add('arrived');
      if (!eewOverlayState.spokenSec.has(0)) {
        eewOverlayState.spokenSec.add(0);
        speakEew('到達しました', true);
      }
      if (eewOverlayState.timer) {
        clearInterval(eewOverlayState.timer);
        eewOverlayState.timer = null;
      }
      return;
    }
    cdEl.textContent = `あと ${sec} 秒`;
    cdEl.classList.remove('arrived');
    if ([10, 5, 3, 2, 1].includes(sec) && !eewOverlayState.spokenSec.has(sec)) {
      eewOverlayState.spokenSec.add(sec);
      speakEew(sec === 10 ? 'あと10秒' : String(sec), true);
    }
  }

  function updateEewOverlay(eew) {
    const ov = $('eewOverlay');
    if (!ov) return;
    // 自宅対象外（遠方のみ・予測震度未設定・解除済み）の場合は表示しない
    if (!eew || eew.state !== 'warning' || !eew.isHomeTarget) {
      if (eew && eew.state === 'none') closeEewOverlay(false);
      return;
    }
    const evId = eew.id || `${eew.place || ''}_${eew.maxIntensity || ''}`;
    if (dismissedEewIds.has(evId)) return;

    const homeInt = eew.homeIntensity || eew.maxIntensity;
    if (!homeInt) return;

    const isNew = !eewOverlayState || eewOverlayState.id !== evId;
    if (isNew) {
      if (eewOverlayState && eewOverlayState.timer) clearInterval(eewOverlayState.timer);
      const eta = typeof eew.etaSec === 'number' && isFinite(eew.etaSec) ? Math.max(0, Math.round(eew.etaSec)) : 15;
      eewOverlayState = {
        id: evId,
        remainingSec: eta,
        spokenSec: new Set(),
        timer: null,
      };
      const placeTxt = `${eew.place || '震源調査中'} ${eew.mag || ''}`.trim();
      $('eewOvPlace').textContent = placeTxt;
      const intEl = $('eewOvInt');
      intEl.textContent = homeInt;
      intEl.style.background = M.INT_COLORS[homeInt] || 'var(--danger)';
      updateEewVoiceButton();
      ov.classList.remove('hidden');

      const areaName = C.APP.areaName || '田原本町';
      const initMsg = eta > 0
        ? `緊急地震速報。${areaName}付近、予想震度${homeInt}。到達まであと${eta}秒`
        : `緊急地震速報。${areaName}付近、予想震度${homeInt}。到達しました`;
      if (eta <= 0) eewOverlayState.spokenSec.add(0);
      speakEew(initMsg, true);

      renderEewOverlayTick();
      if (eewOverlayState.remainingSec > 0) {
        eewOverlayState.timer = setInterval(() => {
          if (!eewOverlayState) return;
          eewOverlayState.remainingSec = Math.max(0, eewOverlayState.remainingSec - 1);
          renderEewOverlayTick();
        }, 1000);
      }
    }
  }

  function renderWeather() {
    const w = state.data.weather;
    $('wxIcon').textContent = w.icon;
    $('wxTemp').innerHTML = w.temp != null ? `${Number(w.temp).toFixed(1)}<small>℃</small>` : '--<small>℃</small>';
    $('wxTelop').textContent = w.telop;

    const box = $('wxWarnings');
    if (!w.warnings.length) {
      box.className = 'wx-warnings warn-none';
      box.innerHTML = `✔ 気象警報・注意報：発表なし（${esc(C.APP.areaName)}）`;
    } else {
      const order = { special: 0, warning: 1, advisory: 2 };
      const list = w.warnings.slice().sort((a, b) => order[a.level] - order[b.level]);
      const hasWarn = list.some((x) => x.level !== 'advisory');
      box.className = `wx-warnings ${hasWarn ? 'warn-active' : 'warn-adv'}`;
      box.innerHTML = `<span class="ww-title">${esc(C.APP.areaName)}に発表中の警報・注意報</span>
        <span class="ww-badges">${list.map((x) => `<span class="ww-badge ${x.level}">${esc(x.name)}</span>`).join('')}</span>`;
    }
    $('wxDaily').innerHTML = w.daily.map((x) => `
      <a class="wd" data-link="jmaForecast"><span class="wd-icon">${esc(x.icon)}</span>
        <span class="wd-info"><span class="wd-day">${esc(x.day)}</span>
          <span class="wd-temp"><span class="hi">${esc(x.hi)}</span>/<span class="lo">${esc(x.lo)}</span>℃</span>
          <span class="wd-pop">☂ ${esc(x.pop)}%</span></span></a>`).join('');
    $('wxHourly').innerHTML = w.hourly.map((x) => `
      <a class="wh" data-link="jmaForecast"><span class="wh-time">${esc(x.time)}</span><span class="wh-icon">${esc(x.icon)}</span>
        <span class="wh-temp">${esc(x.temp)}℃</span><span class="wh-pop">☂${esc(x.pop)}%</span></a>`).join('');

    const lv = w.warnings.some((x) => x.level === 'special' || x.level === 'warning') ? 'danger' : null;
    setCardAlert('cardWeather', lv);
    applyLinks($('cardWeather'));
  }

  function renderRadarLatest() {
    if (state.radarLatest) {
      const t = new Date(state.radarLatest.time * 1000);
      $('radarTime').textContent = `雨雲 ${pad(t.getHours())}:${pad(t.getMinutes())}現在`;
      M.setRainViewerLatest(state.radarLatest);
    } else {
      const now = new Date();
      const base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), Math.floor(now.getMinutes() / 5) * 5);
      $('radarTime').textContent = `雨雲 ${pad(base.getHours())}:${pad(base.getMinutes())}現在`;
      M.renderRadar(state.data.radar.cells, C.APP.radarFrames - 1, C.APP.radarFrames);
    }
  }

  /* ---------------- 中央列：消防・停電／ニュース ---------------- */
  function renderOutageText() {
    const o = $('outageSummary');
    const out = state.data && state.data.fire && state.data.fire.outage;
    if (!o || !out) return;
    const regions = Array.isArray(out.regions) ? out.regions : [];
    o.classList.toggle('outage-alert', out.state !== 'none');

    if (out.state === 'none') {
      o.innerHTML = '⚡ 関西電力（奈良県内）：<span class="st-ok">停電なし</span>';
      return;
    }
    if (out.state === 'error') {
      o.innerHTML = `⚡ 関西電力（奈良県内）：<span class="st-warn">${esc(out.text || '取得エラー（公式で確認）')}</span>`;
      return;
    }
    if (regions.length >= 2) {
      const idx = state.outageIdx % regions.length;
      const r = regions[idx];
      const totalStr = out.count ? `計${Number(out.count).toLocaleString()}軒` : '';
      const cntStr = r.count ? `約${Number(r.count).toLocaleString()}軒` : '';
      o.innerHTML = `⚡ 関西電力（${idx + 1}/${regions.length}地域 ${totalStr}）：${esc(r.municipality)} ${esc(r.area_detail || '')} ${cntStr}（${esc(r.status_text || '停電中')}）`;
      return;
    }
    if (regions.length === 1) {
      const r = regions[0];
      const cntStr = r.count ? `約${Number(r.count).toLocaleString()}軒` : '';
      o.innerHTML = `⚡ 関西電力（${esc(r.municipality)} ${esc(r.area_detail || '')}）：${cntStr} ${esc(r.status_text || '停電中')}`;
      return;
    }
    o.innerHTML = `⚡ 関西電力（${esc(out.area || '奈良県内')}）：${esc(out.text)}`;
  }

  /** 消防出動アイテムが現在時刻から24時間以内か判定する（年跨ぎ考慮、パース不能は除外） */
  function isFireItemWithin24h(x, nowMs) {
    const refMs = typeof nowMs === 'number' ? nowMs : Date.now();
    const rec = x && x.recorded_at ? Date.parse(x.recorded_at) : NaN;
    if (isFinite(rec)) {
      return (refMs - rec) <= 24 * 3600 * 1000;
    }
    const dStr = String((x && x.date) || '').trim();
    const tStr = String((x && x.time) || '').trim();
    const dm = dStr.match(/^(\d{1,2})\/(\d{1,2})$/);
    const tm = tStr.match(/^(\d{1,2}):(\d{2})$/);
    if (!dm || !tm) return false;
    const nowDt = new Date(refMs);
    const mo = Number(dm[1]) - 1;
    const dy = Number(dm[2]);
    const hr = Number(tm[1]);
    const mn = Number(tm[2]);
    for (const yr of [nowDt.getFullYear(), nowDt.getFullYear() - 1]) {
      const cand = new Date(yr, mo, dy, hr, mn, 0, 0);
      if (cand.getMonth() === mo && cand.getDate() === dy && cand.getTime() <= refMs + 3600 * 1000) {
        return (refMs - cand.getTime()) <= 24 * 3600 * 1000;
      }
    }
    return false;
  }

  /** 消防出動の場所・概要テキストから冗長なカタカナ読み仮名や重複語句を削り、見やすく整形する */
  function formatFirePlaceLine(x) {
    const stripKanaParen = (s) => String(s || '').replace(/[（(][ァ-ヶー・\s]+[）)]/g, '').trim();
    const area = stripKanaParen(x.area)
      .replace(/付近[でのにへは、。]*$/, '付近')
      .replace(/[でのにへは、。]+$/, '');
    let detail = stripKanaParen(x.text)
      .replace(/^(?:只今|ただいま)[、,\s]*/, '')
      .trim();

    // detail 内に area と同じ地名が含まれる場合は重複を除いて概要（車両火災等）だけ抽出
    if (area && detail) {
      const areaBase = area.replace(/付近$/, '');
      const idx = detail.indexOf(areaBase);
      if (idx >= 0) {
        detail = detail.slice(idx + areaBase.length)
          .replace(/^付近[でのにへは、,\s]*/, '')
          .replace(/^[でのにへは、,\s]+/, '');
      }
      detail = detail
        .replace(/(?:が)?発生しています。?$/, '')
        .replace(/は(?:鎮火|完了|終了)しました。?$/, '')
        .replace(/[。、,\s]+$/, '')
        .trim();
    }

    const prefix = x.isLocal ? '★ ' : '';
    if (area && detail && detail !== area) {
      return `${prefix}${area}（${detail}）`;
    }
    return `${prefix}${area || detail || '奈良県広域管内'}`;
  }

  function renderFire() {
    const f = state.data.fire;
    $('fireCount').textContent = f.activeCount;
    if (state.outageTimer) {
      clearInterval(state.outageTimer);
      state.outageTimer = null;
    }
    state.outageIdx = 0;
    renderOutageText();
    const regions = (f.outage && Array.isArray(f.outage.regions)) ? f.outage.regions : [];
    if (f.outage && f.outage.state === 'outage' && regions.length >= 2) {
      state.outageTimer = setInterval(() => {
        state.outageIdx++;
        renderOutageText();
      }, 5000);
    }
    const stLabel = { active: '出動中', done: '完了', out: '鎮火' };
    const nowMs = Date.now();
    const activeItems = (f.incidents || []).slice(0, 3);
    const histItems = (f.history || []).filter((x) => isFireItemWithin24h(x, nowMs)).slice(0, 3);
    const baseList = f.activeCount > 0 ? activeItems : histItems;
    const isHistMode = f.activeCount === 0 && baseList.length > 0;
    const headerRow = isHistMode
      ? '<li class="fire-hist-head"><span class="st-muted">現在出動なし・直近履歴</span></li>'
      : '';

    const buildItemsHtml = (list) => list.map((x) => {
      const kind = ['救急', '救助', '火災', '警戒'].includes(x.kind) ? x.kind : 'その他';
      const timeStr = x.date ? `${x.date} ${x.time}` : x.time;
      const placeLine = formatFirePlaceLine(x);
      return `<li class="fire-item-2line ${isHistMode ? 'fire-hist-item' : ''}"><a data-link="fire">
        <span class="f-row1">
          <span class="kind k-${kind}">${esc(x.kind)}</span>
          <span class="f-time">${esc(timeStr)}</span>
          <span class="f-state ${esc(x.state)}">${stLabel[x.state] || esc(x.state)}</span>
        </span>
        <span class="f-row2">${esc(placeLine)}</span>
      </a></li>`;
    }).join('');

    const listEl = $('fireList');
    if (baseList.length > 0) {
      let count = baseList.length;
      listEl.innerHTML = headerRow + buildItemsHtml(baseList.slice(0, count));
      // 文字拡大で枠内に収まりきらない場合は、はみ出さない件数（2件または1件）へ自動調整
      while (count > 1 && listEl.clientHeight > 0 && listEl.scrollHeight > listEl.clientHeight + 1) {
        count -= 1;
        listEl.innerHTML = headerRow + buildItemsHtml(baseList.slice(0, count));
      }
    } else {
      listEl.innerHTML = '<li><a data-link="fire"><span class="f-text st-muted">現在出動なし・直近24時間履歴なし</span></a></li>';
    }
    setCardAlert('cardFire', f.outage.state === 'outage' || f.activeCount >= 5 ? 'warn' : null);
    applyLinks($('cardFire'));
  }

  function renderNews() {
    $('newsList').innerHTML = state.data.news.slice(0, 3).map((n) => {
      const hrefAttr = n.url ? `href="${esc(n.url)}" target="_blank" rel="noopener noreferrer"` : 'data-link="nhk"';
      return `<li><a ${hrefAttr}><span class="n-time">${esc(n.time)}</span><span class="n-title">${n.isAlert ? '⚠ ' : ''}${esc(n.title)}</span></a></li>`;
    }).join('') || '<li><a data-link="nhk"><span class="n-title st-muted">ニュース取得エラー（タップでNHK公式へ）</span></a></li>';
    applyLinks($('cardNews'));
  }

  /* ---------------- 右列：運行情報 ---------------- */
  function renderTraffic() {
    const label = { normal: '平常', delay: '遅延・注意', partial: '一部運休', stop: '見合わせ', error: 'エラー' };
    const roadLabel = { normal: '通常', delay: '規制・注意', partial: '一部規制', stop: '通行止', error: 'エラー' };
    const list = state.data.traffic;
    const shortTraffic = (s) => String(s || '')
      .replace('平常通り運転しています', '平常運転')
      .replace('規制情報はありません', '規制なし');
    $('trafficList').innerHTML = list.map((t) => {
      const hrefAttr = t.url ? `href="${esc(t.url)}" target="_blank" rel="noopener noreferrer"` : `data-link="${esc(t.link)}"`;
      const cls = t.state === 'error' ? 't-delay' : `t-${esc(t.state)}`;
      const badgeCls = t.state === 'error' ? 'delay' : esc(t.state);
      const badgeText = (t.type === 'road' ? roadLabel : label)[t.state] || t.statusText || esc(t.state);
      const mainText = (t.state === 'partial' || t.state === 'stop' || t.state === 'delay')
        ? (t.statusText || shortTraffic(t.text))
        : shortTraffic(t.text);
      return `<li class="${cls}"><a ${hrefAttr}>
        <span class="t-icon">${t.type === 'road' ? '🛣️' : '🚃'}</span>
        <span class="t-name">${esc(t.name)}</span>
        <span class="t-text">${esc(mainText)}</span>
        <span class="t-badge ${badgeCls}">${esc(badgeText)}</span>
      </a></li>`;
    }).join('');
    const lv = list.some((t) => t.state === 'stop') ? 'danger' : list.some((t) => t.state === 'delay' || t.state === 'partial') ? 'warn' : null;
    setCardAlert('cardTraffic', lv);
    applyLinks($('cardTraffic'));
  }

  /* ---------------- 右列：ADS-B ---------------- */
  function renderAdsb() {
    const list = state.data.aircraft.slice().sort((a, b) => a.dist - b.dist);
    $('aircraftList').innerHTML = list.slice(0, 5).map((a) => `
      <li class="${a.heli ? 'heli' : ''}"><a data-link="adsb">
        <span class="ac-call">${a.heli ? '🚁 ' : ''}${esc(a.callsign)} <small class="st-muted">${esc(a.type)}</small></span>
        <span class="ac-alt">${Number(a.alt).toLocaleString()}ft</span>
        <span class="ac-sub">${esc(a.route)}</span>
        <span class="ac-dist">${Number(a.dist).toFixed(1)}km</span>
      </a></li>`).join('') || '<li class="st-muted">検出機体なし（半径45km以内）</li>';
    const nearest = list[0];
    const src = C.get().adsbSource === 'custom' ? 'LAN dump1090' : 'adsb.lol';
    const isBackoff = !!(state.data.adsbBackoff && state.data.adsbNextRetryAt);
    const retryHm = isBackoff
      ? `${String(state.data.adsbNextRetryAt.getHours()).padStart(2, '0')}:${String(state.data.adsbNextRetryAt.getMinutes()).padStart(2, '0')}`
      : '';
    const apiLabel = isBackoff ? '一時停止中' : 'API取得(3分)';
    const fetchedStr = isBackoff
      ? `次回 ${retryHm}`
      : (state.data.adsbFetchedAt
          ? `${String(state.data.adsbFetchedAt.getHours()).padStart(2, '0')}:${String(state.data.adsbFetchedAt.getMinutes()).padStart(2, '0')}`
          : '--:--');
    const interpTxt = state.data.adsbInterpolating
      ? (state.data.adsbBackoff ? '補間中(1秒)' : '補間稼働中(1秒)')
      : (state.data.adsbInterval || '待機');
    $('adsbSummary').innerHTML = `
      <div><span>検出 / 最接近</span><b>${list.length}機 / ${nearest ? `${esc(nearest.callsign)} ${nearest.dist.toFixed(1)}km` : '―'}</b></div>
      <div><span>${apiLabel}</span><b>${fetchedStr}</b></div>
      <div><span>予測補間</span><b>${esc(interpTxt)}</b></div>`;
    $('adsbSummary').title = isBackoff
      ? `取得先：${src}（${state.data.adsbBackoffReason || '一時停止中'} / 次回試行 ${retryHm}）`
      : `取得先：${src}`;
    M.renderAdsb(state.data.aircraft, C.APP.adsbRadiusKm);
    applyLinks($('cardAdsb'));
  }

  /* ---------------- ③ 最下部バー ---------------- */
  const SOURCE_LABELS = [
    ['eew', '地震'], ['intensity', '震度'], ['weather', '天気'], ['river', '河川'],
    ['fire', '消防'], ['outage', '停電'], ['traffic', '交通'], ['aircraft', '航空'], ['news', '報道'],
  ];
  function toHm(str) {
    const m = String(str || '').match(/(\d{2}:\d{2})/);
    return m ? m[1] : '--:--';
  }
  function renderSources() {
    const s = state.data.sources;
    $('sourceStatus').innerHTML = SOURCE_LABELS.map(([k, name]) => {
      const x = s[k] || { status: 'error', time: '--:--:--' };
      const lamp = x.status === 'error' ? 'lamp-error' : x.status === 'alert' ? 'lamp-warn' : 'lamp-ok';
      const hmOnly = toHm(x.time);
      const isDelayed = String(x.time || '').includes('遅延');
      const timeTxt = x.status === 'error' ? 'エラー' : (isDelayed ? `遅延 ${hmOnly}` : hmOnly);
      return `<span class="src s-${x.status === 'error' ? 'error' : x.status === 'alert' ? 'alert' : 'ok'}" title="${esc(name)} (${esc(x.time)})">
        <span class="lamp ${lamp}"></span><span class="src-name">${esc(name)}</span><span class="src-time">${timeTxt}</span></span>`;
    }).join('');
    renderOverall();
  }
  function renderOverall() {
    const el = $('overallNet');
    if (!state.data) return;
    const errs = Object.values(state.data.sources).filter((x) => x.status === 'error').length;
    if (!navigator.onLine) { el.textContent = '総合：オフライン（キャッシュ表示）'; el.className = 'bb-overall off'; }
    else if (errs) { el.textContent = `総合：一部取得エラー（${errs}件）`; el.className = 'bb-overall err'; }
    else { el.textContent = '総合：正常'; el.className = 'bb-overall'; }
  }
  function renderCountdown() {
    const demo = isDemo ? `<span class="bb-demo">DEMO: ${esc(scenario)}</span>` : '';
    const suffix = isDemo ? `次回更新 ${pad(state.countdown)}s（${C.APP.refreshIntervalSec}秒間隔）` : 'リアルタイム稼働中';
    $('nextUpdate').innerHTML = `${demo}${suffix}`;
  }

  /* ---------------- 全体描画 ---------------- */
  function renderAll() {
    renderTopbar();
    renderEew();
    renderRiverCard();
    renderWeather();
    renderRadarLatest();
    renderFire();
    renderNews();
    renderTraffic();
    renderAdsb();
    renderSources();
    renderBattery();
    applyLinks();
  }

  /** デモモード時の定期ダミー更新（実API稼働時は何もしない） */
  function refreshDemoData() {
    if (!isDemo) return;
    state.data = MD.get(scenario, new Date());
    renderAll();
  }

  /** ISO日時文字列から HH:MM:SS を抽出 */
  function isoToHms(iso) {
    if (!iso) return '--:--:--';
    const m = String(iso).match(/T(\d{2}:\d{2}:\d{2})/);
    return m ? m[1] : '--:--:--';
  }

  /** フェーズ4 data.json 接続用：河川データ反映＆増水時の自動優先切替 */
  function applyRiverData(riversObj, stale) {
    if (isDemo || !state.data || !riversObj) return;
    state.data.rivers = riversObj;
    const stations = getRiverStations(state.data);
    const hasErr = riversObj.status === 'error' || (stations.length > 0 && stations.every((s) => s.level === 'error'));
    const rAlert = riverAlertSummary(stations);
    const ts = isoToHms(hasErr ? riversObj.last_success_at : riversObj.updated_at);
    const hmStr = ts.slice(0, 5);
    state.data.riverUpdate = hasErr
      ? '河川取得エラー（公式確認）'
      : (stale ? `遅延中（${hmStr}時点）` : `定期更新 ${hmStr}`);
    state.data.sources.river = {
      status: hasErr ? 'error' : (rAlert || stale ? 'alert' : 'ok'),
      time: stale && !hasErr ? `遅延 ${ts}` : ts,
    };
    if (rAlert && Date.now() >= state.quakePriorityUntil) {
      state.tab = 'river';
    }
    rebuildLiveAlerts();
    renderTopbar();
    renderRiverCard();
    renderSources();
  }

  /** フェーズ4：data.json 全体の反映（rivers / fire / power / traffic / news） */
  function applyDataJson(json, stale) {
    if (isDemo || !state.data || !json) return;

    // 1. 河川水位
    if (json.rivers) applyRiverData(json.rivers, stale);

    // 2. 消防出動（エラー時も前回履歴が消えないよう history / items を安全に反映）
    if (json.fire) {
      const f = json.fire;
      const stMap = { '出動中': 'active', '完了': 'done', '鎮火': 'out' };
      const isErr = f.status === 'error';
      const mapFireItem = (x) => ({
        kind: x.type || 'その他',
        date: x.date || '',
        time: x.time || '--:--',
        area: x.location || '',
        text: x.detail || '',
        state: stMap[x.status] || 'done',
        isLocal: !!x.is_local,
      });
      if (!isErr) {
        state.data.fire.activeCount = Number(f.active_count || 0);
        state.data.fire.incidents = (f.items || []).slice(0, 4).map(mapFireItem);
        state.data.fire.history = (f.history || []).slice(0, 20).map(mapFireItem);
      } else {
        if (Array.isArray(f.items) && f.items.length > 0) {
          state.data.fire.activeCount = Number(f.active_count || 0);
          state.data.fire.incidents = f.items.slice(0, 4).map(mapFireItem);
        }
        if (Array.isArray(f.history) && f.history.length > 0) {
          state.data.fire.history = f.history.slice(0, 20).map(mapFireItem);
        }
      }
      const fTs = isoToHms(isErr ? f.last_success_at : f.updated_at);
      state.data.sources.fire = {
        status: isErr ? 'error' : (stale || Number(f.active_count || 0) >= 5 ? 'alert' : 'ok'),
        time: stale && !isErr ? `遅延 ${fTs}` : fTs,
      };
    }

    // 3. 停電情報（関西電力送配電：奈良県内全域）
    if (json.power) {
      const p = json.power;
      const isErr = p.status === 'error';
      const regions = Array.isArray(p.regions) ? p.regions : [];
      const total = Number(p.total_outage_count ?? p.outage_count ?? 0);
      state.data.fire.outage = isErr
        ? { area: p.area || '奈良県内', count: 0, state: 'error', text: p.detail || '取得エラー（公式で確認）', regions: [] }
        : p.status === 'outage'
          ? { area: p.area || '奈良県内', count: total, state: 'outage', text: p.detail || `計${total}軒 停電中`, regions }
          : { area: p.area || '奈良県内', count: 0, state: 'none', text: p.detail || '停電なし', regions: [] };
      const pTs = isoToHms(isErr ? p.last_success_at : p.updated_at);
      state.data.sources.outage = {
        status: isErr ? 'error' : (p.status === 'outage' || stale ? 'alert' : 'ok'),
        time: stale && !isErr ? `遅延 ${pTs}` : pTs,
      };
    }
    renderFire();

    // 4. 鉄道・道路運行情報
    if (json.traffic) {
      const tr = json.traffic;
      const isErr = tr.status === 'error';
      if (Array.isArray(tr.items) && tr.items.length) {
        const mapTrafficState = (st) => {
          if (st === 'suspend' || st === 'suspended') return 'stop';
          if (st === 'partial_suspend') return 'partial';
          return st || 'normal';
        };
        state.data.traffic = tr.items.map((x) => ({
          name: x.name,
          type: x.category === 'road' ? 'road' : 'rail',
          state: mapTrafficState(x.status),
          statusText: x.status_text || '',
          text: x.summary || '',
          url: x.official_url || '',
        }));
      }
      const hasAlert = (tr.items || []).some((x) => ['suspend', 'suspended', 'partial_suspend', 'delay'].includes(x.status));
      const tTs = isoToHms(isErr ? tr.last_success_at : tr.updated_at);
      state.data.sources.traffic = {
        status: isErr ? 'error' : (hasAlert || stale ? 'alert' : 'ok'),
        time: stale && !isErr ? `遅延 ${tTs}` : tTs,
      };
      renderTraffic();
    }

    // 5. 最新ニュース（NHK）
    if (json.news) {
      const nw = json.news;
      const isErr = nw.status === 'error';
      if (!isErr && Array.isArray(nw.items)) {
        state.data.news = nw.items.slice(0, 3).map((x) => ({
          time: x.time || '--:--',
          title: x.title || '',
          url: x.url || '',
          isAlert: !!x.is_alert,
        }));
      }
      const nTs = isoToHms(isErr ? nw.last_success_at : nw.updated_at);
      state.data.sources.news = {
        status: isErr ? 'error' : (stale ? 'alert' : 'ok'),
        time: stale && !isErr ? `遅延 ${nTs}` : nTs,
      };
      renderNews();
    }

    rebuildLiveAlerts();
    renderTopbar();
    renderSources();
  }
  window.MonitorApp = { applyRiverData, applyDataJson };

  /* ---------------- フェーズ2：リアルタイムAPI接続 ---------------- */
  function startRealtime() {
    if (isDemo || !RT) return;
    state.data.eewLine = { state: 'reconnecting', text: 'P2P WS 接続中…' };
    state.data.aircraft = [];
    state.data.adsbInterval = C.get().adsbSource === 'custom' ? '2秒' : '10秒';
    renderEew();
    renderAdsb();

    realtime = new RT.RealtimeClient({
      onSource({ key, status, time }) {
        if (!state.data) return;
        state.data.sources[key] = { status, time };
        renderSources();
      },
      onEewLine(line) {
        if (!state.data) return;
        state.data.eewLine = line;
        renderEew();
      },
      onEew(eew) {
        if (!state.data) return;
        state.data.eew = eew;
        state.data.monitor = eew.state === 'none'
          ? (state.data.tsunami.state !== 'none' ? { state: 'alert', text: '津波警戒中' } : { state: 'ok', text: '正常監視中' })
          : { state: 'alert', text: '強震警戒中' };
        if (eew.epicenter) {
          state.data.kmoni = Object.assign({}, state.data.kmoni, { epicenter: eew.epicenter });
        }
        // 地震優先自動切替：緊急地震速報（警報）受信時は30分間「地震震度」表示へ
        if (eew.state === 'warning') {
          state.quakePriorityUntil = Date.now() + 30 * 60 * 1000;
          state.tab = 'quake';
          renderRiverCard();
        }
        rebuildLiveAlerts();
        renderTopbar();
        renderEew();
      },
      onTsunami(ts) {
        if (!state.data) return;
        state.data.tsunami = ts;
        if (state.data.eew.state === 'none') {
          state.data.monitor = ts.state !== 'none'
            ? { state: 'alert', text: '津波警戒中' }
            : { state: 'ok', text: '正常監視中' };
        }
        rebuildLiveAlerts();
        renderTopbar();
        renderEew();
      },
      onQuakes({ quakes, latest }) {
        if (!state.data || !quakes.length) return;
        state.data.quakes = quakes;
        if (latest) {
          state.data.quakeIntensity = {
            title: latest.title,
            epicenter: latest.epicenter,
            points: latest.tabPoints,
            _updated: true,
          };
          state.data.kmoni = {
            epicenter: latest.epicenter,
            points: latest.japanPts,
          };
          // 地震優先自動切替：30分以内の新規地震で最大震度4以上 または 奈良県内震度2以上
          const isRecent = latest.rawTime && (Date.now() - latest.rawTime) < 30 * 60 * 1000;
          const isSignificant = (latest.maxScale >= 40) || (latest.naraMaxScale >= 20);
          if (isRecent && isSignificant && state.lastAutoQuakeId !== latest.id) {
            state.lastAutoQuakeId = latest.id;
            state.quakePriorityUntil = latest.rawTime + 30 * 60 * 1000;
            state.tab = 'quake';
            renderRiverCard();
          }
        }
        renderEew();
        if (state.tab === 'quake') renderRiverCard();
      },
      onKmoniMode({ mode, imageUrl }) {
        state.kmoniMode = mode || 'p2p';
        state.kmoniImageUrl = imageUrl || null;
        if (state.data) renderEew();
      },
      onWarnings({ warnings }) {
        if (!state.data) return;
        state.data.weather.warnings = warnings;
        rebuildLiveAlerts();
        renderTopbar();
        renderWeather();
      },
      onWeather(w) {
        if (!state.data) return;
        state.data.weather = Object.assign({}, state.data.weather, {
          temp: w.temp, icon: w.icon, telop: w.telop, daily: w.daily, hourly: w.hourly,
        });
        renderWeather();
      },
      onRadarLatest(latest) {
        state.radarLatest = latest;
        renderRadarLatest();
      },
      onAdsb({ aircraft, intervalLabel, fetchedAt, interpolating, backoff, nextRetryAt, backoffReason }) {
        if (!state.data) return;
        state.data.adsbInterval = intervalLabel;
        if (fetchedAt) state.data.adsbFetchedAt = fetchedAt;
        state.data.adsbInterpolating = !!interpolating;
        state.data.adsbBackoff = !!backoff;
        state.data.adsbNextRetryAt = nextRetryAt || null;
        state.data.adsbBackoffReason = backoffReason || '';
        if (Array.isArray(aircraft)) state.data.aircraft = aircraft;
        renderAdsb();
      },
      onDataJson({ data, stale }) {
        applyDataJson(data, stale);
      },
      onDataJsonError() {
        if (!state.data) return;
        ['river', 'fire', 'outage', 'traffic', 'news'].forEach((k) => {
          const prev = state.data.sources[k];
          state.data.sources[k] = { status: 'error', time: (prev && prev.time) || '--:--:--' };
        });
        renderSources();
      },
    });
    realtime.start();
  }

  /* ---------------- 深夜自動リロード ---------------- */
  const RELOAD_KEY = 'hazardMonitor.lastAutoReload';
  function checkNightlyReload(now) {
    const s = C.get();
    if (!s.autoReload) return;
    const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    if (hhmm !== s.reloadTime) return;
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    let last = null;
    try { last = localStorage.getItem(RELOAD_KEY); } catch (e) { /* noop */ }
    if (last === today) return;
    if (isAlertActive()) {
      console.info('[auto-reload] 警報発令中のためスキップ');
      try { localStorage.setItem(RELOAD_KEY, today); } catch (e) { /* noop */ }
      return;
    }
    try { localStorage.setItem(RELOAD_KEY, today); } catch (e) { /* noop */ }
    location.reload();
  }

  /* ---------------- 自宅設定モーダル ---------------- */
  function openSettings() {
    const s = C.get();
    const f = $('settingsForm');
    f.homeLat.value = s.homeLat ?? '';
    f.homeLon.value = s.homeLon ?? '';
    f.roundCoords.checked = s.roundCoords;
    f.homeLabel.value = s.homeLabel;
    f.hideHomePin.checked = s.hideHomePin;
    f.querySelectorAll('input[name=adsbSource]').forEach((r) => { r.checked = r.value === s.adsbSource; });
    f.adsbCustomUrl.value = s.adsbCustomUrl;
    if (f.dataJsonUrl) f.dataJsonUrl.value = s.dataJsonUrl || '';
    f.reloadTime.value = s.reloadTime;
    f.autoReload.checked = s.autoReload;
    if ($('setEewVoice')) $('setEewVoice').checked = s.eewVoice;
    updateCoordPreview();
    $('settingsModal').classList.remove('hidden');
  }
  function closeSettings() { $('settingsModal').classList.add('hidden'); }
  function updateCoordPreview() {
    const f = $('settingsForm');
    const lat = parseFloat(f.homeLat.value), lon = parseFloat(f.homeLon.value);
    const has = isFinite(lat) && isFinite(lon);
    const base = has ? { lat, lon } : C.REPRESENTATIVE_COORD;
    const out = f.roundCoords.checked
      ? `${(Math.round(base.lat * 100) / 100).toFixed(2)}, ${(Math.round(base.lon * 100) / 100).toFixed(2)}（丸め）`
      : `${base.lat}, ${base.lon}（丸めなし）`;
    $('coordPreview').textContent = `外部API送信座標：${out}${has ? '' : ' ※代表値を使用'}`;
  }
  function onSettingsSaved(s) {
    const home = C.getDisplayCoords();
    M.updateHome(home, { label: s.homeLabel, hidden: s.hideHomePin });
    if (state.data) renderAdsb();
    applyLinks();
    if (realtime) realtime.onSettingsChanged();
  }

  function bindUI() {
    $('btnSettings').addEventListener('click', openSettings);
    $('settingsModal').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeSettings(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSettings(); });
    const f = $('settingsForm');
    ['input', 'change'].forEach((ev) => f.addEventListener(ev, updateCoordPreview));
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      const latV = f.homeLat.value.trim(), lonV = f.homeLon.value.trim();
      if ((latV === '') !== (lonV === '')) { alert('緯度と経度は両方入力するか、両方空欄にしてください。'); return; }
      const src = (f.querySelector('input[name=adsbSource]:checked') || {}).value || 'airplanes.live';
      if (src === 'custom' && !/^https?:\/\//i.test(f.adsbCustomUrl.value.trim())) { alert('カスタムURLは http(s):// から入力してください。'); return; }
      C.save({
        homeLat: latV === '' ? null : Number(latV), homeLon: lonV === '' ? null : Number(lonV),
        roundCoords: f.roundCoords.checked, homeLabel: f.homeLabel.value,
        hideHomePin: f.hideHomePin.checked, adsbSource: src, adsbCustomUrl: f.adsbCustomUrl.value,
        dataJsonUrl: f.dataJsonUrl ? f.dataJsonUrl.value : '',
        reloadTime: f.reloadTime.value, autoReload: f.autoReload.checked,
        eewVoice: $('setEewVoice') ? $('setEewVoice').checked : true,
      });
      closeSettings();
    });
    if ($('btnTestEewVoice')) {
      $('btnTestEewVoice').addEventListener('click', () => {
        speakEew(`緊急地震速報のテストです。${C.APP.areaName || '田原本町'}付近、予想震度4。到達まであと10秒`, true);
      });
    }
    if ($('eewVoiceToggle')) {
      $('eewVoiceToggle').addEventListener('click', () => {
        const next = !C.get().eewVoice;
        C.save({ eewVoice: next });
        updateEewVoiceButton();
        if (!next) { try { if ('speechSynthesis' in global) global.speechSynthesis.cancel(); } catch (e) { /* noop */ } }
      });
    }
    if ($('eewOverlayClose')) {
      $('eewOverlayClose').addEventListener('click', () => closeEewOverlay(true));
    }
    $('btnResetSettings').addEventListener('click', () => {
      if (confirm('この端末に保存した自宅設定をすべて削除し、初期値に戻しますか？')) { C.reset(); openSettings(); }
    });
    C.onChange(onSettingsSaved);

    document.querySelectorAll('#cardRiver .tab').forEach((t) => t.addEventListener('click', () => {
      state.tab = t.dataset.tab; renderRiverCard();
    }));

    window.addEventListener('online', renderNet);
    window.addEventListener('offline', renderNet);

    let rt = null;
    window.addEventListener('resize', () => {
      clearTimeout(rt);
      rt = setTimeout(() => { M.invalidate(); CH.redraw(); }, 150);
    });
  }

  /* ---------------- 画面常時点灯（Screen Wake Lock） ---------------- */
  let wakeLock = null;
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (e) { /* 非対応・拒否時は無視 */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !wakeLock) requestWakeLock(); });

  /* ---------------- Service Worker ---------------- */
  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) return;
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW register failed', e));
  }

  /* ---------------- 起動 ---------------- */
  function start() {
    const s = C.load();
    state.data = MD.get(scenario, new Date());
    if (state.data.defaultTab) state.tab = state.data.defaultTab;

    state.mapsReady = M.init(C.getDisplayCoords(), { label: s.homeLabel, hidden: s.hideHomePin });
    bindUI();
    renderAll();
    renderNet();
    renderClock(new Date());
    renderCountdown();
    initBattery();
    requestWakeLock();
    registerSW();
    startRealtime();
    requestAnimationFrame(() => { M.invalidate(); CH.redraw(); });

    // 1秒タイマー：時計・カウントダウン・深夜リロード判定
    setInterval(() => {
      const now = new Date();
      renderClock(now);
      if (isDemo) {
        state.countdown--;
        if (state.countdown <= 0) { state.countdown = C.APP.refreshIntervalSec; refreshDemoData(); }
        renderCountdown();
      } else if (state.quakePriorityUntil > 0 && Date.now() >= state.quakePriorityUntil) {
        // 30分経過後に新たな強い地震がなければ河川表示へ自動復帰
        state.quakePriorityUntil = 0;
        if (state.tab === 'quake') {
          state.tab = 'river';
          renderRiverCard();
        }
      }
      checkNightlyReload(now);
    }, 1000);

    // 警報見出しローテーション（複数発令時）
    setInterval(() => {
      if (state.data && state.data.alerts.length > 1) { state.alertIdx++; renderTopMessage(); }
    }, 6000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
