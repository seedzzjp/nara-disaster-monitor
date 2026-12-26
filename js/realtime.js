/* =========================================================
 * realtime.js — ブラウザ直結リアルタイムAPI通信・正規化モジュール
 *   1. P2P地震情報 API v2 (WebSocket + REST履歴復元)
 *   2. 気象庁 防災情報JSON (奈良県 290000 -> 田原本町 2936300)
 *   3. Open-Meteo API (models=jma_seamless)
 *   4. RainViewer API (過去＋予報フレーム)
 *   5. ADS-B (api.airplanes.live / 自宅LAN dump1090)
 * ※ 音声・アラーム再生は一切行わない（視覚表示専用）
 * ========================================================= */
(function (global) {
  'use strict';

  const C = global.MonitorConfig;

  const P2P_WS_URL = 'wss://api.p2pquake.net/v2/ws';
  const P2P_HIST_BASE = 'https://api.p2pquake.net/v2/history';
  const JMA_WARN_URL = 'https://www.jma.go.jp/bosai/warning/data/r8/290000.json';
  const RAINVIEWER_URL = 'https://api.rainviewer.com/public/weather-maps.json';
  const BACKOFF_STEPS = [3000, 5000, 10000, 20000, 30000];

  const pad = (n) => String(n).padStart(2, '0');
  const hms = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

  /* ---------------- P2P 震度・都道府県座標マスタ ---------------- */
  const SCALE_MAP = {
    10: '1', 20: '2', 30: '3', 40: '4',
    45: '5弱', 46: '5弱', 50: '5強', 55: '6弱', 60: '6強', 70: '7',
  };

  /** 都道府県代表座標（強震モニタフォールバック地図プロット用） */
  const PREF_COORDS = {
    '北海道': [43.06, 141.35], '青森県': [40.82, 140.74], '岩手県': [39.70, 141.15], '宮城県': [38.27, 140.87],
    '秋田県': [39.72, 140.10], '山形県': [38.24, 140.36], '福島県': [37.75, 140.47], '茨城県': [36.34, 140.45],
    '栃木県': [36.57, 139.88], '群馬県': [36.39, 139.06], '埼玉県': [35.86, 139.65], '千葉県': [35.61, 140.12],
    '東京都': [35.68, 139.76], '神奈川県': [35.45, 139.64], '新潟県': [37.90, 139.02], '富山県': [36.70, 137.21],
    '石川県': [36.59, 136.63], '福井県': [36.07, 136.22], '山梨県': [35.66, 138.57], '長野県': [36.65, 138.18],
    '岐阜県': [35.39, 136.72], '静岡県': [34.98, 138.38], '愛知県': [35.18, 136.91], '三重県': [34.73, 136.51],
    '滋賀県': [35.00, 135.87], '京都府': [35.02, 135.76], '大阪府': [34.69, 135.52], '兵庫県': [34.69, 135.18],
    '奈良県': [34.69, 135.83], '和歌山県': [34.23, 135.17], '鳥取県': [35.50, 134.24], '島根県': [35.47, 133.05],
    '岡山県': [34.66, 133.93], '広島県': [34.40, 132.46], '山口県': [34.19, 131.47], '徳島県': [34.07, 134.55],
    '香川県': [34.34, 134.04], '愛媛県': [33.84, 132.77], '高知県': [33.56, 133.53], '福岡県': [33.59, 130.40],
    '佐賀県': [33.25, 130.30], '長崎県': [32.75, 129.87], '熊本県': [32.79, 130.74], '大分県': [33.24, 131.61],
    '宮崎県': [31.91, 131.42], '鹿児島県': [31.56, 130.56], '沖縄県': [26.21, 127.68],
  };

  /** 奈良県内主要市町村座標（震度タブ地図プロット用） */
  const NARA_CITY_COORDS = {
    '奈良市': [34.685, 135.805], '大和高田市': [34.515, 135.737], '大和郡山市': [34.649, 135.783],
    '天理市': [34.597, 135.837], '橿原市': [34.509, 135.793], '桜井市': [34.519, 135.843],
    '五條市': [34.352, 135.694], '御所市': [34.465, 135.736], '生駒市': [34.692, 135.701],
    '香芝市': [34.541, 135.702], '葛城市': [34.496, 135.724], '宇陀市': [34.525, 135.955],
    '田原本町': [34.554, 135.793], '川西町': [34.581, 135.768], '三宅町': [34.574, 135.774],
    '王寺町': [34.597, 135.706], '広陵町': [34.555, 135.741], '河合町': [34.584, 135.736],
    '斑鳩町': [34.611, 135.732], '安堵町': [34.603, 135.756], '平群町': [34.632, 135.704],
    '三郷町': [34.599, 135.691], '上牧町': [34.568, 135.716], '明日香村': [34.476, 135.819],
    '高取町': [34.448, 135.794], '大淀町': [34.385, 135.784], '吉野町': [34.396, 135.858],
    '十津川村': [33.989, 135.792],
  };

  /** 近畿沿岸 津波予報エリア判定用キーワード */
  const KINKI_COAST_KEYWORDS = [
    '大阪', '兵庫', '和歌山', '三重', '京都', '淡路', '紀伊', '瀬戸内海', '若狭', '熊野灘',
  ];

  /* ---------------- 気象庁 警報・注意報コードマッピング ---------------- */
  const JMA_WARN_CODES = {
    '02': { name: '暴風雪警報', level: 'warning' },
    '03': { name: '大雨警報', level: 'warning' },
    '04': { name: '洪水警報', level: 'warning' },
    '05': { name: '暴風警報', level: 'warning' },
    '06': { name: '大雪警報', level: 'warning' },
    '07': { name: '波浪警報', level: 'warning' },
    '08': { name: '高潮警報', level: 'warning' },
    '10': { name: '大雨注意報', level: 'advisory' },
    '12': { name: '大雪注意報', level: 'advisory' },
    '13': { name: '風雪注意報', level: 'advisory' },
    '14': { name: '雷注意報', level: 'advisory' },
    '15': { name: '強風注意報', level: 'advisory' },
    '16': { name: '波浪注意報', level: 'advisory' },
    '17': { name: '融雪注意報', level: 'advisory' },
    '18': { name: '洪水注意報', level: 'advisory' },
    '19': { name: '高潮注意報', level: 'advisory' },
    '20': { name: '濃霧注意報', level: 'advisory' },
    '21': { name: '乾燥注意報', level: 'advisory' },
    '22': { name: 'なだれ注意報', level: 'advisory' },
    '23': { name: '低温注意報', level: 'advisory' },
    '24': { name: '霜注意報', level: 'advisory' },
    '25': { name: '着氷注意報', level: 'advisory' },
    '26': { name: '着雪注意報', level: 'advisory' },
    '27': { name: 'その他の注意報', level: 'advisory' },
    '32': { name: '暴風雪特別警報', level: 'special' },
    '33': { name: '大雨特別警報', level: 'special' },
    '35': { name: '暴風特別警報', level: 'special' },
    '36': { name: '大雪特別警報', level: 'special' },
    '37': { name: '波浪特別警報', level: 'special' },
    '38': { name: '高潮特別警報', level: 'special' },
  };

  /* ---------------- WMO 天気コード -> アイコン・日本語テロップ ---------------- */
  function decodeWmo(code) {
    const c = Number(code);
    if (c === 0) return { icon: '☀️', telop: '快晴' };
    if (c === 1) return { icon: '🌤️', telop: '晴れ' };
    if (c === 2) return { icon: '⛅', telop: '晴れ時々くもり' };
    if (c === 3) return { icon: '☁️', telop: 'くもり' };
    if (c === 45 || c === 48) return { icon: '🌫️', telop: '霧' };
    if (c === 51 || c === 53 || c === 55) return { icon: '🌦️', telop: '霧雨' };
    if (c === 56 || c === 57) return { icon: '🌧️', telop: '着氷性の霧雨' };
    if (c === 61) return { icon: '🌦️', telop: '弱い雨' };
    if (c === 63) return { icon: '🌧️', telop: '雨' };
    if (c === 65) return { icon: '⛈️', telop: '強い雨' };
    if (c === 66 || c === 67) return { icon: '🌧️', telop: 'みぞれ・凍雨' };
    if (c === 71 || c === 73 || c === 75 || c === 77) return { icon: '❄️', telop: c === 75 ? '大雪' : '雪' };
    if (c === 80) return { icon: '🌦️', telop: 'にわか雨' };
    if (c === 81) return { icon: '🌧️', telop: 'やや強いにわか雨' };
    if (c === 82) return { icon: '⛈️', telop: '激しい雨' };
    if (c === 85 || c === 86) return { icon: '🌨️', telop: 'にわか雪' };
    if (c === 95 || c === 96 || c === 99) return { icon: '⛈️', telop: '雷雨' };
    return { icon: '☁️', telop: 'くもり' };
  }

  function windDirJa(deg) {
    if (!isFinite(deg)) return '';
    const dirs = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
    return dirs[Math.round((((deg % 360) + 360) % 360) / 45) % 8] + 'の風';
  }

  /* ---------------- 距離・方位計算（Haversine） ---------------- */
  function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function bearingDeg(lat1, lon1, lat2, lon2) {
    const rad = Math.PI / 180;
    const p1 = lat1 * rad, p2 = lat2 * rad, dl = (lon2 - lon1) * rad;
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }

  function bearingText(deg) {
    const dirs = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
    return dirs[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
  }

  /* ---------------- ヘリコプター / 防災・消防・ドクターヘリ判定 ---------------- */
  const HELI_TYPES = new Set([
    'A109', 'A119', 'A139', 'A169', 'AW109', 'AW119', 'AW139', 'AW169', 'AW189',
    'AS32', 'AS35', 'AS50', 'AS55', 'AS65', 'AS350', 'AS355', 'AS365', 'EC20', 'EC25',
    'EC30', 'EC35', 'EC45', 'EC55', 'EC75', 'EC120', 'EC130', 'EC135', 'EC145', 'EC155', 'EC225',
    'H125', 'H130', 'H135', 'H145', 'H155', 'H160', 'H175', 'H215', 'H225',
    'B06', 'B06T', 'B212', 'B222', 'B230', 'B407', 'B412', 'B427', 'B429', 'B430', 'B505',
    'BK17', 'BK117', 'MD52', 'MD60', 'MD90', 'EXPL', 'S76', 'S92', 'S70', 'UH1', 'UH60', 'SH60', 'CH47', 'H47',
    'R22', 'R44', 'R66', 'CABR', 'B47G', 'H500', 'MI8', 'NH90', 'V22',
  ]);

  function isHelicopter(raw) {
    const cat = String(raw.category || '').toUpperCase();
    if (cat === 'A7') return true;
    const t = String(raw.t || raw.type || '').toUpperCase().trim();
    if (t && HELI_TYPES.has(t)) return true;
    const call = String(raw.flight || raw.r || '').toUpperCase().trim();
    const alt = Number(raw.alt_baro ?? raw.alt_geom ?? raw.altitude);
    const gs = Number(raw.gs ?? raw.speed);
    if (/^(JA\d{2,4}[A-Z]{0,2}|DRHELI|FIRE|POL|KCG|JCG|NR\d)/.test(call)) {
      if ((isFinite(alt) && alt > 0 && alt <= 3500) && (!isFinite(gs) || gs <= 165)) return true;
    }
    return false;
  }

  /* ---------------- P2P地震情報 パーサ ---------------- */
  function parseP2pTime(str) {
    if (!str) return null;
    // "2026/12/16 11:20:00.123" or "2026/12/16 11:20:00"
    const m = String(str).match(/(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/);
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  }

  function formatQuakeDate(d) {
    if (!d) return { date: '', time: '--:--' };
    const now = new Date();
    const today = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
    const qday = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const date = today === qday ? '' : `${d.getMonth() + 1}/${d.getDate()}`;
    return { date, time: hm(d) };
  }

  function parseQuake551(item) {
    const eq = item.earthquake || {};
    const hyp = eq.hypocenter || {};
    const dt = parseP2pTime(eq.time || item.time);
    const fd = formatQuakeDate(dt);
    const maxInt = SCALE_MAP[eq.maxScale] || (eq.maxScale > 0 ? String(eq.maxScale) : '-');
    const mag = typeof hyp.magnitude === 'number' && hyp.magnitude >= 0 ? hyp.magnitude : null;
    const depth = typeof hyp.depth === 'number' && hyp.depth >= 0 ? hyp.depth : null;
    const place = hyp.name || '震源調査中';
    const epicenter = (typeof hyp.latitude === 'number' && hyp.latitude > 0 && typeof hyp.longitude === 'number' && hyp.longitude > 0)
      ? { lat: hyp.latitude, lon: hyp.longitude } : null;

    // 観測点集計（都道府県別最大震度 -> 強震モニタフォールバック地図用）
    const prefMax = {};
    const localPts = [];
    const seenLocal = new Set();
    (item.points || []).forEach((p) => {
      const sc = p.scale || 0;
      const intStr = SCALE_MAP[sc];
      if (!intStr) return;
      if (p.pref && (!prefMax[p.pref] || sc > prefMax[p.pref].scale)) {
        prefMax[p.pref] = { scale: sc, int: intStr };
      }
      if (p.pref === '奈良県' && p.addr) {
        const city = Object.keys(NARA_CITY_COORDS).find((k) => p.addr.startsWith(k));
        if (city && !seenLocal.has(city)) {
          seenLocal.add(city);
          const [lat, lon] = NARA_CITY_COORDS[city];
          localPts.push({ name: city, int: intStr, scale: sc, lat, lon });
        }
      }
    });

    const japanPts = [];
    Object.keys(prefMax).forEach((pref) => {
      const coord = PREF_COORDS[pref];
      if (coord) japanPts.push({ lat: coord[0], lon: coord[1], int: prefMax[pref].int, pref, scale: prefMax[pref].scale });
    });

    // 奈良県の観測点がない場合は全国上位観測点（都道府県代表）を震度タブ用にフォールバック
    const tabPoints = localPts.length
      ? localPts.sort((a, b) => b.scale - a.scale).slice(0, 8)
      : japanPts.slice().sort((a, b) => b.scale - a.scale).slice(0, 8).map((x) => ({
          name: x.pref, int: x.int, lat: x.lat, lon: x.lon,
        }));

    // 奈良県の最大震度（自動切替判定用）
    const naraMaxScale = localPts.reduce((m, p) => Math.max(m, p.scale || 0), 0);

    return {
      id: item.id || `${eq.time}_${place}`,
      rawTime: dt ? dt.getTime() : 0,
      maxScale: eq.maxScale || 0,
      naraMaxScale,
      date: fd.date,
      time: fd.time,
      place,
      mag: mag != null ? mag : 0,
      magText: mag != null ? `M${mag.toFixed(1)}` : 'M不明',
      depth: depth != null ? depth : 0,
      depthText: depth != null ? (depth === 0 ? 'ごく浅い' : `深さ${depth}km`) : '深さ不明',
      maxInt,
      epicenter,
      japanPts,
      tabPoints,
      title: `${place} ${mag != null ? 'M' + mag.toFixed(1) : ''} ${depth != null ? (depth === 0 ? 'ごく浅い' : '深さ' + depth + 'km') : ''}`.trim(),
    };
  }

  function parseTsunami552(item) {
    if (!item || item.cancelled) {
      return { state: 'none', text: 'なし（近畿沿岸・全国）', kinki: [], allCount: 0, alertText: null };
    }
    const areas = (item.areas || []).filter((a) => a && a.grade && a.grade !== 'Unknown');
    if (!areas.length) {
      return { state: 'none', text: 'なし（近畿沿岸・全国）', kinki: [], allCount: 0, alertText: null };
    }
    const gradeRank = { Watch: 1, Warning: 2, MajorWarning: 3 };
    const gradeLabel = { Watch: '津波注意報', Warning: '津波警報', MajorWarning: '大津波警報' };
    const gradeState = { Watch: 'advisory', Warning: 'warning', MajorWarning: 'major' };

    let maxGrade = 'Watch';
    const kinki = [];
    areas.forEach((a) => {
      if ((gradeRank[a.grade] || 0) > (gradeRank[maxGrade] || 0)) maxGrade = a.grade;
      if (KINKI_COAST_KEYWORDS.some((kw) => String(a.name || '').includes(kw))) {
        kinki.push(a);
      }
    });

    const label = gradeLabel[maxGrade] || '津波予報';
    const state = gradeState[maxGrade] || 'advisory';
    const kinkiNames = kinki.slice(0, 3).map((a) => a.name).join('・');
    const shortText = kinki.length
      ? `${label}（近畿沿岸：${kinkiNames}）`
      : `${label}（全国${areas.length}地域）`;
    const alertText = kinki.length
      ? `【${label}】近畿沿岸（${kinkiNames}ほか）に発令中 ― 沿岸部の方は直ちに避難`
      : `【${label}】全国${areas.length}地域（${areas[0].name}ほか）に発令中`;

    return { state, text: shortText, kinki, allCount: areas.length, alertText };
  }

  function parseEew(item) {
    if (!item) return null;
    if (item.code === 554) {
      return {
        state: 'forecast',
        text: '緊急地震速報（発表検出）― 強い揺れに注意',
        maxIntensity: null,
        epicenter: null,
        time: Date.now(),
      };
    }
    if (item.code === 556) {
      if (item.cancelled) {
        return { state: 'none', text: '緊急地震速報：取消（正常監視中）', maxIntensity: null, epicenter: null, time: Date.now() };
      }
      const eq = item.earthquake || {};
      const hyp = eq.hypocenter || {};
      const areas = item.areas || [];
      let maxSc = 0;
      areas.forEach((a) => { if ((a.scaleFrom || 0) > maxSc) maxSc = a.scaleFrom; if ((a.scaleTo || 0) > maxSc && a.scaleTo < 99) maxSc = a.scaleTo; });
      const maxInt = SCALE_MAP[maxSc] || null;
      const place = hyp.name || '震源調査中';
      const mag = typeof hyp.magnitude === 'number' && hyp.magnitude >= 0 ? `M${hyp.magnitude.toFixed(1)}` : '';
      const epicenter = (typeof hyp.latitude === 'number' && hyp.latitude > 0 && typeof hyp.longitude === 'number' && hyp.longitude > 0)
        ? { lat: hyp.latitude, lon: hyp.longitude } : null;
      const depth = typeof hyp.depth === 'number' && hyp.depth >= 0 ? hyp.depth : 10;
      const originTime = (parseP2pTime(eq.originTime || eq.time || item.time) || new Date()).getTime();

      // 自宅対象判定（奈良県が対象地域に含まれる、または自宅から250km圏内で震度3以上）
      const naraArea = areas.find((a) => /奈良/.test(a.name || ''));
      const home = C.getDisplayCoords();
      const distKm = epicenter ? haversineKm(home.lat, home.lon, epicenter.lat, epicenter.lon) : null;
      const homeSc = naraArea ? (naraArea.scaleTo && naraArea.scaleTo < 99 ? naraArea.scaleTo : naraArea.scaleFrom) : 0;
      const homeInt = SCALE_MAP[homeSc] || (distKm != null && distKm <= 250 && maxSc >= 30 ? maxInt : null);
      const isHomeTarget = Boolean(naraArea && (homeSc >= 30 || maxSc >= 30)) || (distKm != null && distKm <= 250 && maxSc >= 30);

      let etaSec = null;
      if (distKm != null) {
        const hypoDist = Math.sqrt(distKm * distKm + depth * depth);
        const travelSec = hypoDist / 3.5; // S波速度 ≒ 3.5km/s
        const elapsedSec = Math.max(0, (Date.now() - originTime) / 1000);
        etaSec = Math.max(0, Math.round(travelSec - elapsedSec));
      }

      return {
        id: item.id || item._id || `${place}_${eq.time || item.time || ''}`,
        state: 'warning',
        text: `緊急地震速報（警報）${place} ${mag}${maxInt ? ' 最大予測震度' + maxInt : ''}`.trim(),
        maxIntensity: maxInt,
        homeIntensity: homeInt,
        isHomeTarget,
        etaSec,
        epicenter,
        place,
        mag,
        time: (parseP2pTime(item.time) || new Date()).getTime(),
      };
    }
    return null;
  }

  /* ---------------- 気象庁 警報・注意報パーサ ---------------- */
  function parseJmaWarnings(json, areaCode) {
    const target = String(areaCode || C.APP.areaCode);
    const out = [];
    const seen = new Set();
    const bulletins = Array.isArray(json) ? json.slice() : (json ? [json] : []);
    bulletins.sort((a, b) => String((b && b.reportDatetime) || '').localeCompare(String((a && a.reportDatetime) || '')));

    const pushCode = (rawCode, status) => {
      if (status !== '発表' && status !== '継続') return; // 「解除」等は除外
      const code = String(rawCode || '').padStart(2, '0');
      if (seen.has(code)) return;
      seen.add(code);
      let mapped = JMA_WARN_CODES[code];
      if (!mapped) {
        console.warn('[Realtime] Unknown JMA warning code:', code, status);
        mapped = { name: `その他警報・注意報(${code})`, level: 'advisory' };
      }
      out.push({ code, name: mapped.name, level: mapped.level, status });
    };

    bulletins.forEach((b) => {
      if (!b || typeof b !== 'object') return;
      // r8 形式: warning.class20Items[].areaCode / kinds[]
      const c20 = b.warning && Array.isArray(b.warning.class20Items) ? b.warning.class20Items : [];
      c20.forEach((area) => {
        if (String(area.areaCode) !== target) return;
        (area.kinds || []).forEach((w) => pushCode(w.code, w.status));
      });
      // 旧形式フォールバック: areaTypes[].areas[].warnings[]
      if (Array.isArray(b.areaTypes)) {
        b.areaTypes.forEach((at) => {
          (at.areas || []).forEach((area) => {
            if (String(area.code) !== target) return;
            (area.warnings || []).forEach((w) => pushCode(w.code, w.status));
          });
        });
      }
    });

    const order = { special: 0, warning: 1, advisory: 2 };
    out.sort((a, b) => (order[a.level] ?? 9) - (order[b.level] ?? 9));
    return out;
  }

  function extractLatestReportDatetime(json) {
    const bulletins = Array.isArray(json) ? json : (json ? [json] : []);
    let latest = null;
    bulletins.forEach((b) => {
      const dt = b && b.reportDatetime;
      if (dt && (!latest || String(dt) > String(latest))) latest = dt;
    });
    return latest;
  }

  /** フェーズ4の data.json 内バックアップ警報データ（jma_warnings）を正規化 */
  function parseBackupWarnings(backup) {
    if (!Array.isArray(backup)) return [];
    return backup.map((w) => {
      if (typeof w === 'string') {
        const mapped = JMA_WARN_CODES[w.padStart(2, '0')];
        return mapped ? { code: w, name: mapped.name, level: mapped.level } : { name: w, level: 'advisory' };
      }
      if (w && w.code && !w.name) {
        const mapped = JMA_WARN_CODES[String(w.code).padStart(2, '0')] || { name: `気象情報(${w.code})`, level: 'advisory' };
        return { code: String(w.code), name: mapped.name, level: mapped.level };
      }
      return { name: w.name || '', level: w.level || 'advisory' };
    }).filter((x) => x.name);
  }

  /* ---------------- メインコントローラ ---------------- */
  class RealtimeClient {
    constructor(handlers) {
      this.h = handlers || {};
      this.running = false;
      this.ws = null;
      this.wsRetry = 0;
      this.wsTimer = null;
      this.eewClearTimer = null;
      this.timers = [];
      this.adsbTimer = null;
      this.adsbBackoff = false;
      this.backupWarnings = null;
      this.backupAircraft = null;
      this.adsbUsingBackup = false;
      this.jmaDirectFailed = false;
      this.latestQuakes = [];
      this.kmoniFallback = false;
      this.lastSuccess = {};
    }

    emit(name, payload) {
      if (typeof this.h[name] === 'function') {
        try { this.h[name](payload); } catch (e) { console.error('[Realtime]', name, e); }
      }
    }

    reportSource(key, status, now) {
      const t = hms(now || new Date());
      if (status !== 'error') this.lastSuccess[key] = t;
      this.emit('onSource', {
        key,
        status, // 'ok' | 'alert' | 'error'
        time: status === 'error' ? (this.lastSuccess[key] || '--:--:--') : t,
      });
    }

    /** フェーズ4用：data.json 側のバックアップ警報データを登録 */
    setBackupWarnings(jmaWarnings) {
      this.backupWarnings = jmaWarnings;
    }

    start() {
      if (this.running) return;
      this.running = true;

      // ① P2P地震情報（起動時REST復元 + WebSocket常時接続）
      this.fetchP2pHistory();
      this.connectP2pWs();
      this.probeKmoniImage();

      // ②〜⑥ 定期取得タスク（setInterval 直置きではなく、時刻差で判定するウォッチドッグ方式）
      //   タブレット放置・スリープでタイマーが間引かれても、復帰後の最初の tick で必ず再取得される
      this.tasks = [
        { name: 'jma',     ms: 5 * 60 * 1000,  fn: () => this.fetchJmaWarnings(), last: 0 }, // 気象庁 警報・注意報
        { name: 'weather', ms: 15 * 60 * 1000, fn: () => this.fetchWeather(),     last: 0 }, // Open-Meteo
        { name: 'radar',   ms: 5 * 60 * 1000,  fn: () => this.fetchRainViewer(),  last: 0 }, // RainViewer
        { name: 'data',    ms: 3 * 60 * 1000,  fn: () => this.fetchDataJson(),    last: 0 }, // GitHub Actions data.json
      ];
      this.runDueTasks();
      this.timers.push(setInterval(() => this.watchdog(), 20 * 1000));

      // ⑤ ADS-B 航空機（公開10秒 / LAN 2秒 / エラー時30秒バックオフ）
      this.scheduleAdsb(0);

      // オンライン復帰・画面復帰時に即座に再接続・全項目再取得
      this._onOnline = () => this.refreshAll('online');
      this._onVisible = () => { if (document.visibilityState === 'visible') this.refreshAll('visible'); };
      global.addEventListener('online', this._onOnline);
      document.addEventListener('visibilitychange', this._onVisible);
      global.addEventListener('pageshow', this._onVisible);
    }

    /** 期限が来たタスクを実行 */
    runDueTasks(force) {
      const now = Date.now();
      (this.tasks || []).forEach((t) => {
        if (force || now - t.last >= t.ms) {
          t.last = now;
          try { t.fn(); } catch (e) { console.warn('[Realtime] task failed', t.name, e); }
        }
      });
    }

    /** ウォッチドッグ：期限切れタスク・停止したADS-Bループ・切断WSを自動復帰 */
    watchdog() {
      if (!this.running || document.hidden) return;
      this.runDueTasks(false);
      const normalMs = this.getAdsbNormalIntervalMs();
      const adsbLimit = this.adsbBackoff ? 320000 : (normalMs + 15000);
      if (Date.now() - (this.lastAdsbAt || 0) > adsbLimit) this.scheduleAdsb(0);
      if (!this.ws || this.ws.readyState > 1) {
        if (!this.wsTimer || Date.now() - (this.lastWsAttemptAt || 0) > 35000) {
          this.wsRetry = 0;
          this.connectP2pWs();
        }
      }
    }

    /** 画面復帰・オンライン復帰時の強制全再取得 */
    refreshAll(reason) {
      if (!this.running || document.hidden) return;
      console.info('[Realtime] refreshAll:', reason);
      if (!this.ws || this.ws.readyState > 1) { this.wsRetry = 0; this.connectP2pWs(); }
      this.fetchP2pHistory();
      this.runDueTasks(true);
      const elapsed = Date.now() - (this.lastAdsbAt || 0);
      if (reason !== 'visible' || elapsed >= this.getAdsbNormalIntervalMs()) {
        this.scheduleAdsb(200);
      } else {
        const remaining = Math.max(200, this.getAdsbNormalIntervalMs() - elapsed);
        this.scheduleAdsb(remaining);
      }
    }

    stop() {
      this.running = false;
      clearTimeout(this.wsTimer);
      clearTimeout(this.eewClearTimer);
      clearTimeout(this.adsbTimer);
      this.timers.forEach(clearInterval);
      this.timers = [];
      if (this.ws) { try { this.ws.close(); } catch (e) { /* noop */ } this.ws = null; }
      if (this._onOnline) global.removeEventListener('online', this._onOnline);
      if (this._onVisible) {
        document.removeEventListener('visibilitychange', this._onVisible);
        global.removeEventListener('pageshow', this._onVisible);
      }
    }

    /** 自宅設定変更時（座標・丸め・ADS-B URL・data.json URL）に即時反映 */
    onSettingsChanged() {
      if (!this.running) return;
      this.adsbBackoff = false;
      this.fetchWeather();
      this.fetchDataJson();
      this.scheduleAdsb(100);
    }

    /* ---------- ① P2P地震情報 ---------- */
    async fetchP2pHistory() {
      try {
        const [r551, r552, r556] = await Promise.all([
          fetch(`${P2P_HIST_BASE}?codes=551&limit=5`).then((r) => r.ok ? r.json() : Promise.reject(r.status)),
          fetch(`${P2P_HIST_BASE}?codes=552&limit=5`).then((r) => r.ok ? r.json() : Promise.reject(r.status)),
          fetch(`${P2P_HIST_BASE}?codes=556&limit=3`).then((r) => r.ok ? r.json() : Promise.reject(r.status)),
        ]);

        // 最新地震3件（551）
        if (Array.isArray(r551) && r551.length) {
          this.latestQuakes = r551.map(parseQuake551);
          this.emit('onQuakes', { quakes: this.latestQuakes.slice(0, 3), latest: this.latestQuakes[0] });
          this.reportSource('intensity', 'ok');
        } else {
          this.reportSource('intensity', 'ok');
        }

        // 起動時：直近の津波予報（552）が解除されていなければ即座に復元
        if (Array.isArray(r552) && r552.length) {
          const ts = parseTsunami552(r552[0]);
          this.emit('onTsunami', ts);
          if (ts.state !== 'none') this.reportSource('eew', 'alert');
        }

        // 起動時：直近3分以内の有効なEEW（556）があれば復元
        if (Array.isArray(r556) && r556.length) {
          const eew = parseEew(r556[0]);
          if (eew && eew.state === 'warning' && (Date.now() - eew.time) < 3 * 60 * 1000) {
            this.handleEewEvent(eew);
          }
        }
      } catch (e) {
        console.warn('[Realtime] P2P history fetch failed:', e);
        this.reportSource('intensity', 'error');
      }
    }

    connectP2pWs() {
      if (!this.running) return;
      this.lastWsAttemptAt = Date.now();
      clearTimeout(this.wsTimer);
      if (this.ws) { try { this.ws.close(); } catch (e) { /* noop */ } }

      try {
        this.ws = new WebSocket(P2P_WS_URL);
      } catch (e) {
        this.onWsDown();
        return;
      }

      this.ws.onopen = () => {
        this.wsRetry = 0;
        this.emit('onEewLine', { state: 'connected', text: 'P2P WS 接続中' });
        this.reportSource('eew', 'ok');
      };

      this.ws.onmessage = (ev) => {
        let msg = null;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (!msg || typeof msg.code !== 'number') return;

        if (msg.code === 556 || msg.code === 554) {
          const eew = parseEew(msg);
          if (eew) this.handleEewEvent(eew);
        } else if (msg.code === 552) {
          const ts = parseTsunami552(msg);
          this.emit('onTsunami', ts);
          this.reportSource('eew', ts.state !== 'none' ? 'alert' : 'ok');
        } else if (msg.code === 551) {
          const q = parseQuake551(msg);
          this.latestQuakes = [q, ...this.latestQuakes.filter((x) => x.id !== q.id)].slice(0, 5);
          this.emit('onQuakes', { quakes: this.latestQuakes.slice(0, 3), latest: this.latestQuakes[0] });
          const isStrong = ['5弱', '5強', '6弱', '6強', '7'].includes(q.maxInt);
          this.reportSource('intensity', isStrong ? 'alert' : 'ok');
        }
      };

      this.ws.onerror = () => {
        // onclose が続けて発火するが、念のためエラー表示を更新
        this.emit('onEewLine', { state: 'error', text: '切断エラー（再接続待機）' });
        this.reportSource('eew', 'error');
      };

      this.ws.onclose = () => {
        if (!this.running) return;
        this.onWsDown();
      };
    }

    onWsDown() {
      const delay = BACKOFF_STEPS[Math.min(this.wsRetry, BACKOFF_STEPS.length - 1)];
      this.wsRetry++;
      this.emit('onEewLine', { state: 'error', text: `切断エラー（${Math.round(delay / 1000)}秒後再接続）` });
      this.reportSource('eew', 'error');
      clearTimeout(this.wsTimer);
      this.wsTimer = setTimeout(() => this.connectP2pWs(), delay);
    }

    handleEewEvent(eew) {
      clearTimeout(this.eewClearTimer);
      this.emit('onEew', eew);
      this.reportSource('eew', eew.state === 'none' ? 'ok' : 'alert');
      if (eew.state !== 'none') {
        // 3分後に新規報がなければ通常監視へ自動復帰
        this.eewClearTimer = setTimeout(() => {
          this.emit('onEew', { state: 'none', text: '緊急地震速報：なし（正常監視中）', maxIntensity: null, epicenter: null });
          this.reportSource('eew', 'ok');
        }, 3 * 60 * 1000);
      }
    }

    /**
     * 強震モニタ画像の取得可否チェック（HTTPS/CORS/時刻ズレで失敗した場合は
     * 即座に P2P 551 日本地図フォールバックへ切替）
     */
    probeKmoniImage() {
      const now = new Date(Date.now() - 3000);
      const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
      const ymdhms = `${ymd}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      // HTTPS環境では http:// の混在コンテンツがブロックされるため即フォールバック
      if (location.protocol === 'https:') {
        this.kmoniFallback = true;
        this.emit('onKmoniMode', { mode: 'p2p', reason: 'https-fallback' });
        return;
      }
      const url = `http://www.kmoni.bosai.go.jp/data/map_img/RealTimeImg/jma_s/${ymd}/${ymdhms}.jma_s.gif`;
      const img = new Image();
      let settled = false;
      const to = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.kmoniFallback = true;
        this.emit('onKmoniMode', { mode: 'p2p', reason: 'timeout' });
      }, 3000);
      img.onload = () => {
        if (settled) return;
        settled = true; clearTimeout(to);
        this.kmoniFallback = false;
        this.emit('onKmoniMode', { mode: 'image', imageUrl: url });
      };
      img.onerror = () => {
        if (settled) return;
        settled = true; clearTimeout(to);
        this.kmoniFallback = true;
        this.emit('onKmoniMode', { mode: 'p2p', reason: 'error' });
      };
      img.src = url;
    }

    /* ---------- ② 気象庁 警報・注意報 ---------- */
    async fetchJmaWarnings() {
      try {
        const res = await fetch(JMA_WARN_URL, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const warnings = parseJmaWarnings(json, C.APP.areaCode);
        const reportDatetime = extractLatestReportDatetime(json);
        this.jmaDirectFailed = false;
        this.emit('onWarnings', { warnings, source: 'jma', reportDatetime });
        const hasAlert = warnings.some((w) => w.level === 'warning' || w.level === 'special');
        this.reportSource('weather', hasAlert ? 'alert' : 'ok');
      } catch (e) {
        console.warn('[Realtime] JMA warnings fetch failed:', e);
        this.jmaDirectFailed = true;
        // フェーズ4バックアップ（data.json 内 jma_warnings）があればフォールバック適用
        if (this.backupWarnings) {
          const warnings = parseBackupWarnings(this.backupWarnings);
          this.emit('onWarnings', { warnings, source: 'backup' });
          const hasAlert = warnings.some((w) => w.level === 'warning' || w.level === 'special');
          this.reportSource('weather', hasAlert ? 'alert' : 'ok');
        } else {
          this.reportSource('weather', 'error');
        }
      }
    }

    /* ---------- ③ Open-Meteo 天気予報 ---------- */
    async fetchWeather() {
      const c = C.getApiCoords(); // 丸めON時は小数点第2位に丸めた座標
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lon}`
        + '&models=jma_seamless'
        + '&current=temperature_2m,weather_code,wind_speed_10m,wind_direction_10m'
        + '&hourly=temperature_2m,precipitation_probability,precipitation,weather_code'
        + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum'
        + '&timezone=Asia%2FTokyo&forecast_days=3';
      try {
        const res = await fetch(url, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const cur = json.current || {};
        const wmo = decodeWmo(cur.weather_code);
        const windStr = isFinite(cur.wind_speed_10m)
          ? ` ${windDirJa(cur.wind_direction_10m)} ${(cur.wind_speed_10m / 3.6).toFixed(1)}m/s`
          : '';

        // 3日分予報
        const dObj = json.daily || {};
        const dayLabels = ['今日', '明日', '明後日'];
        const daily = (dObj.time || []).slice(0, 3).map((_, i) => {
          const dw = decodeWmo((dObj.weather_code || [])[i]);
          const popRaw = (dObj.precipitation_probability_max || [])[i];
          const psum = (dObj.precipitation_sum || [])[i];
          const pop = popRaw != null ? Math.round(popRaw) : (psum != null ? (psum > 0 ? Math.min(100, Math.round(psum * 20)) : 0) : 0);
          return {
            day: dayLabels[i] || `+${i}日`,
            icon: dw.icon,
            hi: dObj.temperature_2m_max && dObj.temperature_2m_max[i] != null ? Math.round(dObj.temperature_2m_max[i]) : '--',
            lo: dObj.temperature_2m_min && dObj.temperature_2m_min[i] != null ? Math.round(dObj.temperature_2m_min[i]) : '--',
            pop,
          };
        });

        // 現在時刻以降の6時間分
        const hObj = json.hourly || {};
        const hTimes = hObj.time || [];
        const now = new Date();
        const nowKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:00`;
        let startIdx = hTimes.findIndex((t) => t > nowKey);
        if (startIdx < 0) startIdx = 0;
        const hourly = [];
        for (let i = startIdx; i < Math.min(hTimes.length, startIdx + 6); i++) {
          const hw = decodeWmo((hObj.weather_code || [])[i]);
          const popRaw = (hObj.precipitation_probability || [])[i];
          const prec = (hObj.precipitation || [])[i];
          const pop = popRaw != null ? Math.round(popRaw) : (prec != null ? (prec > 0 ? Math.min(100, Math.round(prec * 30)) : 0) : 0);
          const hh = String(hTimes[i]).slice(11, 13);
          hourly.push({
            time: `${hh}時`,
            icon: hw.icon,
            temp: hObj.temperature_2m && hObj.temperature_2m[i] != null ? Math.round(hObj.temperature_2m[i]) : '--',
            pop,
          });
        }

        this.emit('onWeather', {
          temp: cur.temperature_2m != null ? Number(cur.temperature_2m) : null,
          icon: wmo.icon,
          telop: `${wmo.telop}${windStr}`,
          daily,
          hourly,
          apiCoords: c,
        });
        this.reportSource('weather', 'ok');
      } catch (e) {
        console.warn('[Realtime] Open-Meteo fetch failed:', e);
        this.reportSource('weather', 'error');
      }
    }

    /* ---------- ④ RainViewer 雨雲レーダー ---------- */
    async fetchRainViewer() {
      try {
        const res = await fetch(RAINVIEWER_URL, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const host = json.host || 'https://tilecache.rainviewer.com';
        const past = ((json.radar && json.radar.past) || []).map((f) => ({ time: f.time, path: f.path, host }));
        const latest = past[past.length - 1];
        if (latest) {
          this.emit('onRadarLatest', latest);
          this.reportSource('weather', 'ok');
        }
      } catch (e) {
        console.warn('[Realtime] RainViewer fetch failed:', e);
        this.reportSource('weather', 'error');
      }
    }

    /* ---------- ⑤ ADS-B 航空機 ---------- */
    getAdsbNormalIntervalMs() {
      return C.get().adsbSource === 'custom' ? 2000 : ((C.APP.adsbIntervalSec || 180) * 1000);
    }

    scheduleAdsb(delayMs) {
      if (!this.running) return;
      clearTimeout(this.adsbTimer);
      const waitMs = Math.max(1000, Number(delayMs) || 180000);
      this.adsbNextAt = Date.now() + waitMs;
      if (!this.adsbWatchdogTimer) {
        this.adsbWatchdogTimer = setInterval(() => {
          if (!this.running || document.hidden || this.adsbInFlight) return;
          if (this.adsbNextAt && Date.now() >= this.adsbNextAt + 2000) {
            this.fetchAdsb();
          }
        }, 30000);
      }
      if (document.hidden) return;
      this.adsbTimer = setTimeout(() => this.fetchAdsb(), waitMs);
    }

    async fetchJsonWithTimeout(url, timeoutMs = 10000) {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const res = await fetch(url, {
          cache: 'no-cache',
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (res.status === 429) {
          const err = new Error('HTTP 429');
          err.isRateLimit = true;
          throw err;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async fetchAdsb() {
      if (!this.running || this.adsbInFlight) return;
      if (document.hidden) {
        this.scheduleAdsb(this.getAdsbNormalIntervalMs());
        return;
      }
      this.adsbInFlight = true;
      this.lastAdsbAt = Date.now();
      const isCustom = C.get().adsbSource === 'custom';
      const home = C.getDisplayCoords(); // 距離計算は端末内の自宅座標を使用
      const normalMs = this.getAdsbNormalIntervalMs();
      const backoffMs = (C.APP.adsbBackoffSec || 300) * 1000;
      let nextDelayMs = normalMs;

      try {
        // 1. カスタム LAN dump1090 URL が指定されている場合は最優先
        if (isCustom) {
          const url = C.getAdsbUrl();
          try {
            const json = await this.fetchJsonWithTimeout(url, 5000);
            const rawList = Array.isArray(json.ac) ? json.ac : (Array.isArray(json.aircraft) ? json.aircraft : []);
            const list = this.normalizeAdsbList(rawList, home);
            const nowDt = new Date();
            this.lastValidAircraft = list;
            this.adsbBackoff = false;
            this.adsbFailStreak = 0;
            this.adsbUsingBackup = false;
            this.emit('onAdsb', {
              aircraft: list,
              intervalLabel: '2秒(LAN)',
              fetchedAt: nowDt,
              interpolating: false,
              backoff: false,
              nextRetryAt: null,
            });
            this.reportSource('aircraft', 'ok', nowDt);
            nextDelayMs = 2000;
            return;
          } catch (e) {
            console.warn('[Realtime] Custom LAN ADS-B failed:', e);
            this.adsbBackoff = true;
            nextDelayMs = 30000;
            const retryAt = new Date(Date.now() + nextDelayMs);
            this.emit('onAdsb', {
              aircraft: this.lastValidAircraft || null,
              intervalLabel: `一時停止中(次回 ${hm(retryAt)})`,
              interpolating: false,
              backoff: true,
              nextRetryAt: retryAt,
            });
            this.reportSource('aircraft', this.lastValidAircraft ? 'alert' : 'error');
            return;
          }
        }

        // 2. 公開モード：APIキーなしブラウザ直結 (adsb.lol / adsb.fi) を3分間隔で試行
        const ac = C.getApiCoords();
        const directUrls = [
          `https://api.adsb.lol/v2/lat/${ac.lat}/lon/${ac.lon}/dist/25`,
          `https://opendata.adsb.fi/api/v2/lat/${ac.lat}/lon/${ac.lon}/dist/25`,
        ];
        let sawRateLimit = false;
        for (const u of directUrls) {
          try {
            const json = await this.fetchJsonWithTimeout(u, 10000);
            const rawList = Array.isArray(json.ac) ? json.ac : (Array.isArray(json.aircraft) ? json.aircraft : []);
            const list = this.normalizeAdsbList(rawList, home);
            const nowDt = new Date();
            this.lastValidAircraft = list;
            this.adsbBackoff = false;
            this.adsbFailStreak = 0;
            this.adsbUsingBackup = false;
            this.emit('onAdsb', {
              aircraft: list,
              intervalLabel: '3分(1秒補間)',
              fetchedAt: nowDt,
              interpolating: true,
              backoff: false,
              nextRetryAt: null,
            });
            this.reportSource('aircraft', 'ok', nowDt);
            nextDelayMs = normalMs;
            return;
          } catch (e) {
            if (e && e.isRateLimit) sawRateLimit = true;
            console.warn(`[Realtime] ADS-B fetch failed (${u}):`, e && e.message ? e.message : e);
          }
        }

        // 3. 429・通信エラー時は一時停止中（次回試行時刻）を明示し、最大10分（600秒）バックオフで自動リトライ
        this.adsbBackoff = true;
        this.adsbFailStreak = (this.adsbFailStreak || 0) + 1;
        const baseBackoffMs = sawRateLimit ? backoffMs : normalMs;
        nextDelayMs = Math.min(600_000, baseBackoffMs * Math.min(2, this.adsbFailStreak));
        const retryAt = new Date(Date.now() + nextDelayMs);
        const reasonText = sawRateLimit ? '429上限到達のため一時停止' : '通信エラーのため一時待機';
        const pauseLabel = `一時停止(次回 ${hm(retryAt)})`;

        if (this.lastValidAircraft && this.lastValidAircraft.length > 0) {
          this.emit('onAdsb', {
            aircraft: this.lastValidAircraft,
            intervalLabel: pauseLabel,
            interpolating: true,
            backoff: true,
            nextRetryAt: retryAt,
            backoffReason: reasonText,
          });
          this.reportSource('aircraft', 'alert');
          return;
        }

        if (this.backupAircraft && this.backupAircraft.status === 'ok') {
          this.adsbUsingBackup = true;
          const list = this.normalizeAdsbList(this.backupAircraft.items || [], home);
          const prov = this.backupAircraft.provider || 'data.json';
          const dt = this.backupAircraft.updated_at ? new Date(this.backupAircraft.updated_at) : null;
          const validDt = dt && isFinite(dt.getTime()) ? dt : null;
          this.emit('onAdsb', {
            aircraft: list,
            intervalLabel: sawRateLimit ? pauseLabel : `待機(${prov}/次回 ${hm(retryAt)})`,
            fetchedAt: validDt,
            interpolating: true,
            backoff: true,
            nextRetryAt: retryAt,
            backoffReason: `${reasonText}（${prov}バックアップ表示中）`,
          });
          this.reportSource('aircraft', 'alert', validDt || undefined);
          return;
        }

        this.emit('onAdsb', {
          aircraft: null,
          intervalLabel: pauseLabel,
          interpolating: false,
          backoff: true,
          nextRetryAt: retryAt,
          backoffReason: reasonText,
        });
        this.reportSource('aircraft', 'error');
      } finally {
        // どのようなエラー・例外が発生しても必ず次回タイマーを再スケジュールする
        this.adsbInFlight = false;
        this.scheduleAdsb(nextDelayMs);
      }
    }

    /* ---------- ⑥ GitHub Actions data.json 定期取得（3分間隔） ---------- */
    async fetchDataJson() {
      if (!this.running) return;
      const base = C.getDataJsonUrl();
      const sep = base.includes('?') ? '&' : '?';
      const url = `${base}${sep}t=${Date.now()}`;
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const genMs = json.generated_at ? Date.parse(json.generated_at) : NaN;
        const ageMin = isFinite(genMs) ? Math.max(0, (Date.now() - genMs) / 60000) : 0;
        const stale = isFinite(genMs) && ageMin >= 60;

        // 気象庁警報バックアップを登録し、直結取得失敗中なら即座にフォールバック反映
        if (json.jma_warnings && json.jma_warnings.status === 'ok' && Array.isArray(json.jma_warnings.items)) {
          this.setBackupWarnings(json.jma_warnings.items);
          if (this.jmaDirectFailed) {
            const warnings = parseBackupWarnings(json.jma_warnings.items);
            this.emit('onWarnings', { warnings, source: 'backup' });
            const hasAlert = warnings.some((w) => w.level === 'warning' || w.level === 'special');
            this.reportSource('weather', hasAlert ? 'alert' : 'ok');
          }
        }
        // data.json 内 aircraft スナップショットをバックアップ登録し、公開フォールバック中なら即反映
        if (json.aircraft && typeof json.aircraft === 'object') {
          this.backupAircraft = json.aircraft;
          if (C.get().adsbSource !== 'custom' && (this.adsbUsingBackup || this.adsbBackoff)) {
            this.fetchAdsb();
          }
        }
        this.emit('onDataJson', { data: json, stale, ageMin: Math.round(ageMin) });
      } catch (e) {
        console.warn('[Realtime] data.json fetch failed:', e);
        this.emit('onDataJsonError', e);
      }
    }

    normalizeAdsbList(rawList, home) {
      const cleanIdent = (v) => {
        const s = String(v || '').trim();
        if (!s || /[\x00-\x1f\x7f]/.test(s)) return '';
        if (s.includes('@@@') || /^[ @?*._\-]+$/.test(s)) return '';
        if (!/[A-Za-z0-9]/.test(s)) return '';
        return s;
      };
      const normalizeCallsign = (flight, reg, acType, hex) => {
        return cleanIdent(flight)
          || cleanIdent(reg)
          || (cleanIdent(acType) ? `${cleanIdent(acType)} (便名不明)` : '')
          || hex.toUpperCase();
      };

      const list = [];
      rawList.forEach((a) => {
        if (typeof a.lat !== 'number' || typeof a.lon !== 'number') return;
        const hex = String(a.hex || '').toLowerCase();
        if (!hex) return;
        const dist = haversineKm(home.lat, home.lon, a.lat, a.lon);
        if (dist > 45) return; // 半径45km以内を対象
        const brg = bearingDeg(home.lat, home.lon, a.lat, a.lon);
        const altRaw = a.alt_baro === 'ground' ? 0 : Number(a.alt_baro ?? a.alt_geom ?? a.altitude ?? a.alt ?? 0);
        const alt = isFinite(altRaw) ? Math.max(0, Math.round(altRaw)) : 0;
        const type = cleanIdent(a.t || a.type);
        const callsign = normalizeCallsign(a.flight || a.callsign, a.r, type, hex);
        const track = isFinite(Number(a.track)) ? Number(a.track) : null;
        const gs = isFinite(Number(a.gs)) ? Number(a.gs) : null;
        const heli = a.heli === true || isHelicopter(a);
        const dir = bearingText(brg);
        const hdgText = track != null ? `${bearingText(track)}向` : '';
        const route = heli
          ? `回転翼/ヘリ（${dir}${hdgText ? '・' + hdgText : ''}）`
          : `${dir} ${hdgText || '飛行中'}`.trim();
        list.push({ hex, callsign, type, alt, gs, dist, bearing: brg, track, lat: a.lat, lon: a.lon, route, heli });
      });
      list.sort((a, b) => a.dist - b.dist);
      return list;
    }
  }

  global.RealtimeMonitor = {
    RealtimeClient,
    parseJmaWarnings,
    parseBackupWarnings,
    decodeWmo,
    JMA_WARN_CODES,
  };
})(window);
