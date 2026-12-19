/* =========================================================
 * config.js — デフォルト設定 / localStorage 読み書き / プライバシー設定
 *
 * 【プライバシー方針】公開リポジトリ運用のため、コード内には
 * 広域代表値（田原本町役場付近）以外の座標を一切含めない。
 * 個人の自宅座標などはすべて端末の localStorage にのみ保存する。
 * ========================================================= */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'hazardMonitor.settings.v1';

  /** 広域代表値：田原本町役場付近（公開情報） */
  const REPRESENTATIVE_COORD = Object.freeze({ lat: 34.5542, lon: 135.7928 });

  /** ユーザー設定のデフォルト（localStorage に保存される項目） */
  const DEFAULT_SETTINGS = Object.freeze({
    homeLat: null,            // 未入力時は代表値
    homeLon: null,
    roundCoords: true,        // 外部API送信時に小数点2桁へ丸める
    homeLabel: '自宅',
    hideHomePin: false,
    adsbSource: 'airplanes.live', // 'airplanes.live' | 'custom'
    adsbCustomUrl: '',
    dataJsonUrl: '',              // 空欄時はホスティングURLから自動判定
    reloadTime: '03:30',
    autoReload: true,
    eewVoice: true,               // 自宅対象EEW時の音声読み上げ
  });

  /** アプリ固定設定（コード管理・個人情報なし） */
  const APP = Object.freeze({
    areaName: '田原本町',
    areaCode: '2936300',            // 気象庁 二次細分区域（田原本町）
    officeCode: '290000',           // 奈良県
    refreshIntervalSec: 60,         // フェーズ1：ダミー更新間隔（表示用）
    radarFrames: 13,                // 過去60分（5分刻み）＋現在
    adsbRadiusKm: [10, 20, 30],
    adsbRadiusNm: 20,               // 半径20海里≒約37km
    adsbIntervalSec: 180,           // 公開API（adsb.lol）デフォルト取得間隔（3分）
    adsbBackoffSec: 300,            // 429・エラー時バックオフ（5分）
    adsbEndpoint: 'https://api.airplanes.live/v2/point/{lat}/{lon}/{radiusNm}',
    dataBasePath: './data/',        // フェーズ2：GitHub Actions が生成する JSON 置き場
  });

  /** 公式ページリンク（タップ遷移先） */
  const LINKS = Object.freeze({
    kmoni: 'http://www.kmoni.bosai.go.jp/',
    jmaQuake: 'https://www.jma.go.jp/bosai/map.html#contents=earthquake_map',
    jmaTsunami: 'https://www.jma.go.jp/bosai/map.html#contents=tsunami',
    jmaEew: 'https://www.data.jma.go.jp/eew/data/nc/index.html',
    river: 'https://www.river.go.jp/index',
    jmaForecast: 'https://www.jma.go.jp/bosai/forecast/#area_type=offices&area_code=290000',
    jmaWarning: 'https://www.jma.go.jp/bosai/warning/#area_type=class20s&area_code=2936300&lang=ja',
    jmaNowc: 'https://www.jma.go.jp/bosai/nowc/',
    fire: 'https://www.naraksk119.jp/',
    kanden: 'https://www.kansai-td.co.jp/teiden-info/index.php',
    nhk: 'https://www3.nhk.or.jp/news/',
    kintetsu: 'https://www.kintetsu.jp/unkou/unkou.html',
    jrwest: 'https://trafficinfo.westjr.co.jp/kinki.html',
    nexco: 'https://www.c-ihighway.jp/',
    adsb: 'https://globe.airplanes.live/',
  });

  function isValidLat(v) { return typeof v === 'number' && isFinite(v) && v >= 20 && v <= 46; }
  function isValidLon(v) { return typeof v === 'number' && isFinite(v) && v >= 122 && v <= 154; }
  function isValidTime(v) { return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v); }

  function sanitize(raw) {
    const s = Object.assign({}, DEFAULT_SETTINGS);
    if (!raw || typeof raw !== 'object') return s;
    const lat = raw.homeLat === '' || raw.homeLat == null ? null : Number(raw.homeLat);
    const lon = raw.homeLon === '' || raw.homeLon == null ? null : Number(raw.homeLon);
    if (isValidLat(lat) && isValidLon(lon)) { s.homeLat = lat; s.homeLon = lon; }
    s.roundCoords = raw.roundCoords !== undefined ? !!raw.roundCoords : DEFAULT_SETTINGS.roundCoords;
    if (typeof raw.homeLabel === 'string' && raw.homeLabel.trim()) s.homeLabel = raw.homeLabel.trim().slice(0, 12);
    s.hideHomePin = !!raw.hideHomePin;
    s.adsbSource = raw.adsbSource === 'custom' ? 'custom' : 'airplanes.live';
    if (typeof raw.adsbCustomUrl === 'string') {
      const u = raw.adsbCustomUrl.trim();
      s.adsbCustomUrl = /^https?:\/\//i.test(u) ? u.slice(0, 300) : '';
    }
    if (s.adsbSource === 'custom' && !s.adsbCustomUrl) s.adsbSource = 'airplanes.live';
    if (typeof raw.dataJsonUrl === 'string') {
      const du = raw.dataJsonUrl.trim();
      s.dataJsonUrl = (/^(https?:\/\/|\.?\/)/i.test(du)) ? du.slice(0, 300) : '';
    }
    if (isValidTime(raw.reloadTime)) s.reloadTime = raw.reloadTime;
    s.autoReload = raw.autoReload !== undefined ? !!raw.autoReload : DEFAULT_SETTINGS.autoReload;
    s.eewVoice = raw.eewVoice !== undefined ? !!raw.eewVoice : DEFAULT_SETTINGS.eewVoice;
    return s;
  }

  let current = null;
  const listeners = [];

  function load() {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) { raw = null; }
    current = sanitize(raw);
    return current;
  }

  function save(next) {
    current = sanitize(Object.assign({}, current || DEFAULT_SETTINGS, next));
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(current)); } catch (e) { console.warn('settings save failed', e); }
    listeners.forEach((fn) => { try { fn(current); } catch (e) { console.error(e); } });
    return current;
  }

  function reset() {
    try { localStorage.removeItem(STORAGE_KEY); } catch (e) { /* noop */ }
    current = sanitize(null);
    listeners.forEach((fn) => fn(current));
    return current;
  }

  function get() { return current || load(); }
  function onChange(fn) { listeners.push(fn); }

  /** 地図ピン表示用：端末内の正確な座標（未設定なら代表値） */
  function getDisplayCoords() {
    const s = get();
    if (s.homeLat != null && s.homeLon != null) return { lat: s.homeLat, lon: s.homeLon, isCustom: true };
    return { lat: REPRESENTATIVE_COORD.lat, lon: REPRESENTATIVE_COORD.lon, isCustom: false };
  }

  /** 外部API送信用：丸めON時は小数点2桁（約1km単位） */
  function getApiCoords() {
    const c = getDisplayCoords();
    if (!get().roundCoords) return { lat: c.lat, lon: c.lon, rounded: false };
    return { lat: Math.round(c.lat * 100) / 100, lon: Math.round(c.lon * 100) / 100, rounded: true };
  }

  /** ADS-B 取得URL（フェーズ4で使用）。座標は必ず getApiCoords() を使う */
  function getAdsbUrl() {
    const s = get();
    if (s.adsbSource === 'custom' && s.adsbCustomUrl) return s.adsbCustomUrl;
    const c = getApiCoords();
    return APP.adsbEndpoint.replace('{lat}', c.lat).replace('{lon}', c.lon).replace('{radiusNm}', APP.adsbRadiusNm);
  }

  /** data.json 取得URLの自動判定（設定モーダル指定時はそちらを優先） */
  function getDataJsonUrl() {
    const s = get();
    if (s.dataJsonUrl) return s.dataJsonUrl;
    const host = (global.location && global.location.hostname) || '';
    if (/\.github\.io$/i.test(host)) {
      const owner = host.replace(/\.github\.io$/i, '');
      const segs = (global.location.pathname || '').split('/').filter(Boolean);
      const repo = segs[0] || `${owner}.github.io`;
      return `https://raw.githubusercontent.com/${owner}/${repo}/data/data.json`;
    }
    return './data.json';
  }

  global.MonitorConfig = {
    STORAGE_KEY, REPRESENTATIVE_COORD, DEFAULT_SETTINGS, APP, LINKS,
    load, save, reset, get, onChange, getDisplayCoords, getApiCoords, getAdsbUrl, getDataJsonUrl,
  };
})(window);
