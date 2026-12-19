/* =========================================================
 * maps.js — Leaflet 地図の初期化・描画インターフェース
 * フェーズ3対応：
 *   - assets/rivers_nara.geojson 初回読込＋layer.setStyle()による差分更新
 *   - 河川観測所ピンの差分更新（L.circleMarker + ツールチップ）
 *   - 河川マップモード ⇔ 地震震度マップモード（震源×・震度バッジ・fitBounds）切替
 *   - RainViewer タイルアニメーション（旧レイヤー破棄）
 *   - ADS-B 機体マーカー hex キー差分更新
 *   - 強震モニタ画像＋P2P地震情報(551)日本地図自動フォールバック
 * ========================================================= */
(function (global) {
  'use strict';

  const GSI_PALE = 'https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png';
  const GSI_ATTR = '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener noreferrer">国土地理院</a>';
  const RIVER_GEOJSON_URL = './assets/rivers_nara.geojson';

  /** 震度カラー（強震モニタ風） */
  const INT_COLORS = {
    '0': '#1f3a8a', '1': '#2a7fd4', '2': '#36c0a8', '3': '#7fe050', '4': '#ffee00',
    '5弱': '#ffbf00', '5強': '#ff8c00', '6弱': '#ff4d00', '6強': '#ff1a00', '7': '#d30000',
  };

  /** 河川レベル別スタイル（フェーズ3仕様） */
  const RIVER_STYLES = {
    normal:     { color: '#38bdf8', weight: 3, dashArray: null,  glow: false },
    caution:    { color: '#facc15', weight: 4, dashArray: null,  glow: false },
    evacuation: { color: '#fb923c', weight: 5, dashArray: null,  glow: false },
    danger:     { color: '#ef4444', weight: 6, dashArray: null,  glow: true  },
    error:      { color: '#64748b', weight: 3, dashArray: '6 6', glow: false },
  };
  const RIVER_COLORS = {
    normal: '#38bdf8', caution: '#facc15', evacuation: '#fb923c', danger: '#ef4444', error: '#64748b',
  };

  /** 気象庁 降水強度カラー（デモ用ダミー雨雲） */
  function rainColor(mm) {
    if (mm >= 80) return '#b40068';
    if (mm >= 50) return '#ff2800';
    if (mm >= 30) return '#ff9900';
    if (mm >= 20) return '#faf500';
    if (mm >= 10) return '#0041ff';
    if (mm >= 5) return '#218cff';
    if (mm >= 1) return '#a0d2ff';
    return '#f2f2ff';
  }

  /** 強震モニタ平常時の観測点風背景点（主要都市の公開座標） */
  const KMONI_BASE = [
    [43.06, 141.35], [41.77, 140.73], [40.82, 140.74], [39.70, 141.15], [38.27, 140.87], [39.72, 140.10], [38.24, 140.36],
    [37.75, 140.47], [36.34, 140.45], [36.57, 139.88], [36.39, 139.06], [35.86, 139.65], [35.61, 140.12], [35.68, 139.76],
    [35.45, 139.64], [37.90, 139.02], [36.70, 137.21], [36.59, 136.63], [36.07, 136.22], [35.66, 138.57], [36.65, 138.18],
    [35.39, 136.72], [34.98, 138.38], [35.18, 136.91], [34.73, 136.51], [35.00, 135.87], [35.02, 135.76], [34.69, 135.52],
    [34.69, 135.18], [34.69, 135.83], [34.23, 135.17], [35.50, 134.24], [35.47, 133.05], [34.66, 133.93], [34.40, 132.46],
    [34.19, 131.47], [34.07, 134.55], [34.34, 134.04], [33.84, 132.77], [33.56, 133.53], [33.59, 130.40], [33.25, 130.30],
    [32.75, 129.87], [32.79, 130.74], [33.24, 131.61], [31.91, 131.42], [31.56, 130.56], [33.73, 135.99], [34.35, 135.69],
  ];

  const maps = {};
  const layers = {};
  let homeCoords = null;
  let homeOpts = { label: '自宅', hidden: false };

  // 河川 GeoJSON レイヤー・観測所ピン差分更新管理
  let riverGeoLoaded = false;
  let riverGeoGroup = null;
  let riverStationGroup = null;
  let quakeOverlayGroup = null;
  const riverLayers = {};         // river_id -> { glow, halo, main }
  const riverStationMarkers = {}; // river_id -> { marker, tooltipText }
  let lastRiverStations = null;
  let currentRiverMode = null;

  // RainViewer タイルレイヤー管理（メモリリーク防止）
  let rvLayers = [];
  let rvActiveIdx = -1;

  // ADS-B 差分更新管理
  let adsbRingsKey = '';
  const adsbMarkers = new Map(); // hex -> { marker, callsign, heli, dir }

  const hasLeaflet = () => typeof global.L !== 'undefined';

  function fallback(id, msg) {
    const el = document.getElementById(id);
    if (el && !el.querySelector('.map-fallback')) {
      const d = document.createElement('div');
      d.className = 'map-fallback';
      d.textContent = msg || '地図を読み込めません（オフライン）';
      el.appendChild(d);
    }
  }

  function createMap(id, opts) {
    const m = L.map(id, Object.assign({
      zoomControl: false, attributionControl: true, zoomSnap: 0.25, zoomDelta: 0.5,
      tap: true, inertia: true, worldCopyJump: false,
    }, opts || {}));
    m.attributionControl.setPrefix(false);
    L.tileLayer(GSI_PALE, { attribution: GSI_ATTR, maxZoom: 18, minZoom: 3, crossOrigin: true }).addTo(m);
    return m;
  }

  function offsetLatLon(lat, lon, distKm, bearingDeg) {
    const R = 6371;
    const br = bearingDeg * Math.PI / 180;
    const p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180, dr = distKm / R;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(dr) + Math.cos(p1) * Math.sin(dr) * Math.cos(br));
    const l2 = l1 + Math.atan2(Math.sin(br) * Math.sin(dr) * Math.cos(p1), Math.cos(dr) - Math.sin(p1) * Math.sin(p2));
    return [p2 * 180 / Math.PI, l2 * 180 / Math.PI];
  }

  function homeMarker() {
    const icon = L.divIcon({ className: '', html: '<div class="pin-home"></div>', iconSize: [20, 20], iconAnchor: [10, 20] });
    const mk = L.marker([homeCoords.lat, homeCoords.lon], { icon, interactive: false, keyboard: false, zIndexOffset: 1000 });
    mk.bindTooltip(homeOpts.label, { permanent: true, direction: 'top', offset: [0, -20], className: 'pin-label' });
    return mk;
  }

  function resetGroup(map, key) {
    if (layers[key]) layers[key].clearLayers();
    else layers[key] = L.layerGroup().addTo(map);
    return layers[key];
  }

  function drawHomePins() {
    ['river', 'radar', 'adsb'].forEach((k) => {
      if (!maps[k]) return;
      const g = resetGroup(maps[k], k + 'Home');
      if (!homeOpts.hidden) homeMarker().addTo(g);
    });
  }

  function clearRainViewerLayers() {
    if (!maps.radar) return;
    rvLayers.forEach((l) => {
      try { maps.radar.removeLayer(l); } catch (e) { /* noop */ }
    });
    rvLayers = [];
    rvActiveIdx = -1;
  }

  /** GeoJSON を初回のみ読み込み、各 river_id のレイヤー参照を構築 */
  async function loadRiverGeoJson() {
    if (riverGeoLoaded || !maps.river) return;
    riverGeoLoaded = true;
    try {
      const res = await fetch(RIVER_GEOJSON_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const geo = await res.json();
      if (!riverGeoGroup) riverGeoGroup = L.layerGroup();

      (geo.features || []).forEach((feat) => {
        const rid = feat.properties && feat.properties.river_id;
        if (!rid) return;
        const glow = L.geoJSON(feat, {
          interactive: false,
          style: { color: '#ef4444', weight: 12, opacity: 0, lineCap: 'round', lineJoin: 'round' },
        }).addTo(riverGeoGroup);
        const halo = L.geoJSON(feat, {
          interactive: false,
          style: { color: '#08121e', weight: 6, opacity: 0.55, lineCap: 'round', lineJoin: 'round' },
        }).addTo(riverGeoGroup);
        const main = L.geoJSON(feat, {
          interactive: false,
          style: { color: RIVER_STYLES.normal.color, weight: RIVER_STYLES.normal.weight, opacity: 0.95, lineCap: 'round', lineJoin: 'round' },
        }).addTo(riverGeoGroup);
        riverLayers[rid] = { glow, halo, main };
      });

      if (currentRiverMode !== 'quake' && !maps.river.hasLayer(riverGeoGroup)) {
        riverGeoGroup.addTo(maps.river);
      }
      if (lastRiverStations) applyRiverStyles(lastRiverStations);
    } catch (e) {
      console.warn('[Maps] rivers_nara.geojson load failed:', e);
      riverGeoLoaded = false;
    }
  }

  /** 河川カラーライン＆観測所ピンの差分更新（setStyle / setTooltipContent） */
  function applyRiverStyles(stations) {
    if (!maps.river) return;
    if (!riverStationGroup) riverStationGroup = L.layerGroup();
    const byId = {};
    (stations || []).forEach((st) => { byId[st.river_id] = st; });

    // 1. GeoJSON 流路ラインのスタイル差分更新
    Object.keys(riverLayers).forEach((rid) => {
      const st = byId[rid];
      const lv = (st && st.level) || 'normal';
      const style = RIVER_STYLES[lv] || RIVER_STYLES.normal;
      const lr = riverLayers[rid];
      lr.glow.setStyle({ opacity: style.glow ? 0.38 : 0, weight: style.weight + 8 });
      lr.halo.setStyle({ weight: style.weight + 2.5, opacity: lv === 'error' ? 0.35 : 0.6 });
      lr.main.setStyle({
        color: style.color,
        weight: style.weight,
        dashArray: style.dashArray,
        opacity: lv === 'error' ? 0.85 : 0.96,
      });
      if (lv === 'danger') {
        lr.glow.bringToFront();
        lr.halo.bringToFront();
        lr.main.bringToFront();
      }
    });

    // 2. 観測所ピンの差分更新
    const dirMap = { teragawa: 'right', asukagawa: 'right', sogagawa: 'bottom', yamatogawa: 'right' };
    const offMap = { teragawa: [8, 0], asukagawa: [8, 0], sogagawa: [0, 8], yamatogawa: [8, -10] };
    (stations || []).forEach((st) => {
      const rid = st.river_id;
      const lv = st.level || 'normal';
      const style = RIVER_STYLES[lv] || RIVER_STYLES.normal;
      const radius = lv === 'danger' ? 7 : lv === 'evacuation' ? 6.5 : 5.5;
      const label = lv === 'error'
        ? `${st.river_name}：${st.station_name} 欠測`
        : lv === 'normal'
          ? `${st.river_name}：${st.station_name}`
          : `${st.river_name}：${st.station_name} ${Number(st.current_m).toFixed(2)}m`;

      const existing = riverStationMarkers[rid];
      if (existing) {
        existing.marker.setLatLng([st.lat, st.lon]);
        existing.marker.setStyle({
          radius,
          fillColor: style.color,
          color: '#ffffff',
          weight: lv === 'danger' ? 2.5 : 1.8,
          fillOpacity: 1,
        });
        if (existing.tooltipText !== label) {
          existing.marker.setTooltipContent(label);
          existing.tooltipText = label;
        }
      } else {
        const dir = dirMap[rid] || 'right';
        const mk = L.circleMarker([st.lat, st.lon], {
          radius,
          fillColor: style.color,
          color: '#ffffff',
          weight: lv === 'danger' ? 2.5 : 1.8,
          fillOpacity: 1,
          interactive: false,
        }).bindTooltip(label, {
          permanent: true,
          direction: dir,
          offset: offMap[rid] || [8, 0],
          className: 'pin-label',
        }).addTo(riverStationGroup);
        riverStationMarkers[rid] = { marker: mk, tooltipText: label };
      }
    });
  }

  /* ---------------- 公開インターフェース ---------------- */
  const MonitorMaps = {
    INT_COLORS, RIVER_COLORS, RIVER_STYLES, rainColor, offsetLatLon,

    /**
     * @param {{lat:number, lon:number}} home 表示用座標（端末内座標）
     * @param {{label:string, hidden:boolean}} opts
     */
    init(home, opts) {
      homeCoords = home; homeOpts = Object.assign(homeOpts, opts || {});
      if (!hasLeaflet()) {
        ['mapKmoni', 'mapRiver', 'mapRadar', 'mapAdsb'].forEach((id) => fallback(id));
        return false;
      }
      maps.kmoni = createMap('mapKmoni', { attributionControl: true });
      maps.kmoni.fitBounds([[30.5, 129], [45.3, 145.5]]);
      maps.river = createMap('mapRiver');
      riverGeoGroup = L.layerGroup().addTo(maps.river);
      riverStationGroup = L.layerGroup().addTo(maps.river);
      quakeOverlayGroup = L.layerGroup();
      loadRiverGeoJson();
      this.fitRiver('river');
      maps.radar = createMap('mapRadar');
      maps.radar.setView([home.lat, home.lon], 10);
      maps.adsb = createMap('mapAdsb');
      this.fitAdsb();
      drawHomePins();
      return true;
    },

    fitRiver(mode, quakeIntensity) {
      if (!maps.river) return;
      if (mode === 'quake') {
        const coords = [];
        if (quakeIntensity && quakeIntensity.epicenter) {
          coords.push([quakeIntensity.epicenter.lat, quakeIntensity.epicenter.lon]);
        }
        ((quakeIntensity && quakeIntensity.points) || []).forEach((p) => {
          if (typeof p.lat === 'number' && typeof p.lon === 'number') coords.push([p.lat, p.lon]);
        });
        if (homeCoords) coords.push([homeCoords.lat, homeCoords.lon]);
        if (coords.length >= 2) {
          maps.river.fitBounds(L.latLngBounds(coords), { padding: [24, 24], maxZoom: 10.5 });
        } else {
          // 地震データなし時は奈良県中心の広域地図
          maps.river.setView([34.5542, 135.7928], 8.5);
        }
      } else {
        maps.river.fitBounds([[34.475, 135.675], [34.615, 135.930]], { padding: [6, 6] });
      }
    },

    fitAdsb() {
      if (!maps.adsb) return;
      const b = L.latLng(homeCoords.lat, homeCoords.lon).toBounds(31 * 2000);
      maps.adsb.fitBounds(b, { padding: [4, 4] });
    },

    /** 自宅設定変更時 */
    updateHome(home, opts) {
      homeCoords = home; homeOpts = Object.assign(homeOpts, opts || {});
      if (!hasLeaflet() || !maps.river) return;
      drawHomePins();
      maps.radar.setView([home.lat, home.lon], maps.radar.getZoom());
      adsbRingsKey = '';
      this.fitAdsb();
    },

    invalidate() {
      Object.values(maps).forEach((m) => m.invalidateSize({ animate: false }));
    },

    /** 強震モニタ枠 */
    renderKmoni(kmoni) {
      const wrap = document.querySelector('.kmoni-wrap');
      const cap = wrap && wrap.querySelector('.map-caption');
      if (cap && kmoni && kmoni.caption) cap.textContent = kmoni.caption;

      let imgEl = wrap && wrap.querySelector('.kmoni-img');
      if (kmoni && kmoni.mode === 'image' && kmoni.imageUrl && wrap) {
        if (!imgEl) {
          imgEl = document.createElement('img');
          imgEl.className = 'kmoni-img';
          imgEl.alt = 'リアルタイム強震モニタ';
          imgEl.onerror = () => { imgEl.classList.add('hidden'); };
          wrap.appendChild(imgEl);
        }
        imgEl.src = kmoni.imageUrl;
        imgEl.classList.remove('hidden');
      } else if (imgEl) {
        imgEl.classList.add('hidden');
      }

      if (!maps.kmoni) return;
      const g = resetGroup(maps.kmoni, 'kmoni');
      const pts = (kmoni && kmoni.points) || [];
      KMONI_BASE.forEach(([la, lo]) => {
        L.circleMarker([la, lo], { radius: 2, stroke: false, fillColor: INT_COLORS['0'], fillOpacity: 0.75, interactive: false }).addTo(g);
      });
      pts.forEach((p) => {
        L.circleMarker([p.lat, p.lon], { radius: 5, color: '#000', weight: 0.6, fillColor: INT_COLORS[p.int] || '#888', fillOpacity: 1, interactive: false }).addTo(g);
      });
      if (kmoni && kmoni.epicenter) {
        const icon = L.divIcon({ className: '', html: '<div class="pin-epicenter">×</div>', iconSize: [20, 20], iconAnchor: [10, 10] });
        L.marker([kmoni.epicenter.lat, kmoni.epicenter.lon], { icon, interactive: false }).addTo(g);
        if (kmoni.showWaves) {
          L.circle([kmoni.epicenter.lat, kmoni.epicenter.lon], { radius: 160000, color: '#3ea6ff', weight: 1.5, fill: false, interactive: false }).addTo(g);
          L.circle([kmoni.epicenter.lat, kmoni.epicenter.lon], { radius: 90000, color: '#ff3b3b', weight: 2, fillColor: '#ff3b3b', fillOpacity: 0.08, interactive: false }).addTo(g);
        }
      }
    },

    /**
     * 左下地図：河川マップモード ⇔ 地震震度マップモード
     * @param {Array} stations rivers.stations 配列
     * @param {'river'|'quake'} mode
     * @param {{epicenter?:{lat,lon}, points?:Array}} quakeIntensity
     */
    renderRiver(stations, mode, quakeIntensity) {
      if (!maps.river) return;
      lastRiverStations = stations || [];
      const modeChanged = currentRiverMode !== mode;
      currentRiverMode = mode;

      if (mode === 'river') {
        if (quakeOverlayGroup && maps.river.hasLayer(quakeOverlayGroup)) {
          maps.river.removeLayer(quakeOverlayGroup);
        }
        if (riverGeoGroup && !maps.river.hasLayer(riverGeoGroup)) riverGeoGroup.addTo(maps.river);
        if (riverStationGroup && !maps.river.hasLayer(riverStationGroup)) riverStationGroup.addTo(maps.river);
        applyRiverStyles(lastRiverStations);
        if (modeChanged) this.fitRiver('river');
      } else {
        if (riverGeoGroup && maps.river.hasLayer(riverGeoGroup)) maps.river.removeLayer(riverGeoGroup);
        if (riverStationGroup && maps.river.hasLayer(riverStationGroup)) maps.river.removeLayer(riverStationGroup);
        if (!quakeOverlayGroup) quakeOverlayGroup = L.layerGroup();
        quakeOverlayGroup.clearLayers();

        if (quakeIntensity && quakeIntensity.epicenter) {
          const epIcon = L.divIcon({ className: '', html: '<div class="pin-epicenter">×</div>', iconSize: [22, 22], iconAnchor: [11, 11] });
          L.marker([quakeIntensity.epicenter.lat, quakeIntensity.epicenter.lon], { icon: epIcon, interactive: false, zIndexOffset: 900 })
            .addTo(quakeOverlayGroup);
        }
        ((quakeIntensity && quakeIntensity.points) || []).forEach((p) => {
          if (typeof p.lat !== 'number' || typeof p.lon !== 'number') return;
          const icon = L.divIcon({
            className: '',
            html: `<div class="pin-int" style="--c:${INT_COLORS[p.int] || '#888'}">${p.int}</div>`,
            iconSize: [20, 20], iconAnchor: [10, 10],
          });
          L.marker([p.lat, p.lon], { icon, interactive: false }).addTo(quakeOverlayGroup);
        });
        if (!maps.river.hasLayer(quakeOverlayGroup)) quakeOverlayGroup.addTo(maps.river);
        if (modeChanged || (quakeIntensity && quakeIntensity._updated)) {
          this.fitRiver('quake', quakeIntensity);
        }
      }
    },

    /** RainViewer 最新1フレームのみ静止表示（更新時に旧レイヤーを必ず破棄） */
    setRainViewerLatest(frame) {
      if (!maps.radar || !frame) return;
      if (layers.radar) layers.radar.clearLayers();
      clearRainViewerLayers();
      const tileUrl = `${frame.host}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`;
      const layer = L.tileLayer(tileUrl, {
        opacity: 0.65,
        zIndex: 400,
        maxNativeZoom: 7,
        maxZoom: 18,
        crossOrigin: true,
      }).addTo(maps.radar);
      rvLayers = [layer];
      rvActiveIdx = 0;
    },

    /** デモ用ダミー雨雲レーダー描画 */
    renderRadar(cells, frame, frames) {
      if (!maps.radar) return;
      if (rvLayers.length) clearRainViewerLayers();
      const g = resetGroup(maps.radar, 'radar');
      const back = (frames - 1) - frame;
      (cells || []).forEach((c) => {
        const lat = c.lat - c.vy * back, lon = c.lon - c.vx * back;
        const rings = [[1.0, c.intensity * 0.25], [0.7, c.intensity * 0.55], [0.4, c.intensity]];
        rings.forEach(([k, mm]) => {
          L.circle([lat, lon], { radius: c.r * 1000 * k, stroke: false, fillColor: rainColor(mm), fillOpacity: 0.55, interactive: false }).addTo(g);
        });
      });
    },

    /** ADS-B：距離リング＋機体マーカー（hex キーによる差分更新） */
    renderAdsb(aircraft, ringsKm) {
      if (!maps.adsb) return;
      const c = [homeCoords.lat, homeCoords.lon];
      const rk = `${c[0].toFixed(4)},${c[1].toFixed(4)}|${(ringsKm || [10, 20, 30]).join(',')}`;
      if (rk !== adsbRingsKey) {
        adsbRingsKey = rk;
        const rg = resetGroup(maps.adsb, 'adsbRings');
        (ringsKm || [10, 20, 30]).forEach((km) => {
          L.circle(c, { radius: km * 1000, color: '#3d79b0', weight: 1, dashArray: '4 4', fill: false, interactive: false }).addTo(rg);
          const lbl = offsetLatLon(c[0], c[1], km, 0);
          L.marker(lbl, { interactive: false, icon: L.divIcon({ className: '', iconSize: [1, 1] }) })
            .bindTooltip(`${km}km`, { permanent: true, direction: 'center', className: 'ring-label' }).addTo(rg);
        });
      }

      if (!layers.adsbAc) layers.adsbAc = L.layerGroup().addTo(maps.adsb);
      const ag = layers.adsbAc;
      const seen = new Set();

      (aircraft || []).forEach((a) => {
        const key = String(a.hex || a.callsign);
        seen.add(key);
        const pos = (typeof a.lat === 'number' && typeof a.lon === 'number')
          ? [a.lat, a.lon]
          : offsetLatLon(c[0], c[1], a.dist, a.bearing);
        const hdg = a.track != null ? a.track : (a.bearing + 135) % 360;
        const glyph = a.heli ? '✚' : '✈';
        const rot = a.heli ? 0 : hdg - 90;
        const dir = (a.bearing % 360) < 180 ? 'left' : 'right';

        const existing = adsbMarkers.get(key);
        if (existing) {
          // 新規レスポンス到着時は急激なワープを抑えつつ実測へ補正
          const dLat = Math.abs(pos[0] - existing.lat);
          const dLon = Math.abs(pos[1] - existing.lon);
          if (dLat < 0.05 && dLon < 0.05) {
            existing.lat = existing.lat * 0.35 + pos[0] * 0.65;
            existing.lon = existing.lon * 0.35 + pos[1] * 0.65;
          } else {
            existing.lat = pos[0];
            existing.lon = pos[1];
          }
          existing.gs = typeof a.gs === 'number' && isFinite(a.gs) ? a.gs : null;
          existing.track = a.track != null && isFinite(a.track) ? a.track : null;
          existing.marker.setLatLng([existing.lat, existing.lon]);
          const el = existing.marker.getElement();
          const planeEl = el && el.querySelector('.pin-plane');
          if (planeEl) {
            planeEl.style.transform = `rotate(${rot}deg)`;
            if (existing.heli !== !!a.heli) {
              planeEl.classList.toggle('heli', !!a.heli);
              planeEl.textContent = glyph;
              existing.heli = !!a.heli;
            }
          }
          if (existing.callsign !== a.callsign) {
            existing.marker.setTooltipContent(a.callsign);
            existing.callsign = a.callsign;
          }
        } else {
          const icon = L.divIcon({
            className: '',
            html: `<div class="pin-plane ${a.heli ? 'heli' : ''}" style="transform:rotate(${rot}deg)">${glyph}</div>`,
            iconSize: [18, 18], iconAnchor: [9, 9],
          });
          const mk = L.marker(pos, { icon, interactive: false })
            .bindTooltip(a.callsign, {
              permanent: true, direction: dir, offset: [dir === 'left' ? -8 : 8, 0], className: 'pin-label',
            })
            .addTo(ag);
          adsbMarkers.set(key, {
            marker: mk,
            callsign: a.callsign,
            heli: !!a.heli,
            dir,
            lat: pos[0],
            lon: pos[1],
            gs: typeof a.gs === 'number' && isFinite(a.gs) ? a.gs : null,
            track: a.track != null && isFinite(a.track) ? a.track : null,
          });
        }
      });

      adsbMarkers.forEach((entry, key) => {
        if (!seen.has(key)) {
          ag.removeLayer(entry.marker);
          adsbMarkers.delete(key);
        }
      });

      if (!global.__adsbInterpTimer) {
        global.__adsbInterpTimer = setInterval(() => {
          if (document.hidden || adsbMarkers.size === 0) return;
          adsbMarkers.forEach((entry) => {
            if (entry.gs != null && entry.gs > 0 && entry.track != null) {
              const distKm = (entry.gs * 1.852) / 3600;
              const next = offsetLatLon(entry.lat, entry.lon, distKm, entry.track);
              entry.lat = next[0];
              entry.lon = next[1];
              entry.marker.setLatLng(next);
            }
          });
        }, 1000);
      }
    },
  };

  global.MonitorMaps = MonitorMaps;
})(window);
