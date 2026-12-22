/* =========================================================
 * mockData.js — 平常時 / デモ警報時 ダミーデータ
 * フェーズ3：rivers をフェーズ4 data.json と完全互換な標準スキーマへ統一
 *
 * 呼び出し: MockData.get(scenario, now)  scenario = normal|rain|quake|tsunami|error
 * ========================================================= */
(function (global) {
  'use strict';

  const pad = (n) => String(n).padStart(2, '0');
  const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const hms = (d) => `${hm(d)}:${pad(d.getSeconds())}`;
  const ago = (now, min) => new Date(now.getTime() - min * 60000);
  const isoJst = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}+09:00`;
  const clone = (o) => JSON.parse(JSON.stringify(o));

  /** 決定論的な擬似乱数（表示が毎回同じになるように） */
  function prng(seed) {
    let s = seed % 2147483647; if (s <= 0) s += 2147483646;
    return () => (s = (s * 16807) % 2147483647) / 2147483647;
  }

  /** 対象4観測所マスタ（位置は公開観測所の概略座標） */
  const RIVER_STATIONS = [
    {
      river_id: 'teragawa', river_name: '寺川', station_name: '田原本',
      lat: 34.5585, lon: 135.7950,
      thresholds: { standby: 2.50, caution: 3.00, evacuation: 3.50, danger: 4.00 },
    },
    {
      river_id: 'asukagawa', river_name: '飛鳥川', station_name: '大和高田',
      lat: 34.5250, lon: 135.7780,
      thresholds: { standby: 1.50, caution: 1.90, evacuation: 2.40, danger: 2.70 },
    },
    {
      river_id: 'sogagawa', river_name: '曽我川', station_name: '神楽',
      lat: 34.5140, lon: 135.7580,
      thresholds: { standby: 2.10, caution: 2.60, evacuation: 3.20, danger: 3.60 },
    },
    {
      river_id: 'yamatogawa', river_name: '大和川', station_name: '王寺',
      lat: 34.5980, lon: 135.7060,
      thresholds: { standby: 2.80, caution: 3.50, evacuation: 4.60, danger: 5.20 },
    },
  ];

  function riverLevel(th, v) {
    if (v == null || !isFinite(v)) return 'error';
    if (v >= th.danger) return 'danger';
    if (v >= th.evacuation) return 'evacuation';
    if (v >= th.caution || v >= th.standby) return 'caution';
    return 'normal';
  }

  function calcTrend(history) {
    if (!history || history.length < 2) return 'flat';
    const diff = history[history.length - 1].value - history[history.length - 2].value;
    if (diff >= 0.03) return 'up';
    if (diff <= -0.03) return 'down';
    return 'flat';
  }

  /** 直近12時間（1時間毎13点）の { time, value } 履歴を生成 */
  function makeHistory(now, start, end, seed, shape) {
    const r = prng(seed);
    const baseMin = Math.floor(now.getMinutes() / 10) * 10;
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), baseMin, 0);
    const out = [];
    for (let i = 0; i <= 12; i++) {
      const t = i / 12;
      const f = shape === 'surge' ? Math.pow(t, 2.2) : shape === 'rise' ? t : 0.5 - 0.5 * Math.cos(t * Math.PI);
      const noise = (r() - 0.5) * Math.max(0.03, Math.abs(end - start) * 0.06);
      const val = i === 12 ? end : Math.max(0, +(start + (end - start) * f + noise).toFixed(2));
      const dt = new Date(base.getTime() - (12 - i) * 3600000);
      out.push({ time: hm(dt), value: val });
    }
    return out;
  }

  /** フェーズ4 data.json 互換の rivers オブジェクトを生成 */
  function makeRivers(now, spec, overallStatus) {
    const stations = RIVER_STATIONS.map((st, i) => {
      const sp = spec[st.river_id];
      if (!sp || sp === 'error') {
        return Object.assign({}, st, {
          current_m: null,
          trend: 'flat',
          level: 'error',
          history: [],
        });
      }
      const history = makeHistory(now, sp[0], sp[1], 1000 + i * 77, sp[2]);
      const current_m = history[history.length - 1].value;
      return Object.assign({}, st, {
        current_m,
        trend: sp[3] || calcTrend(history),
        level: riverLevel(st.thresholds, current_m),
        history,
      });
    });
    return {
      updated_at: isoJst(now),
      status: overallStatus || 'ok',
      stations,
    };
  }

  function sourcesAll(now, status) {
    const keys = ['eew', 'intensity', 'weather', 'river', 'fire', 'outage', 'traffic', 'aircraft', 'news'];
    const offs = { eew: 0, intensity: 1, weather: 2, river: 4, fire: 1, outage: 3, traffic: 2, aircraft: 0, news: 5 };
    const o = {};
    keys.forEach((k) => { o[k] = { status: status || 'ok', time: hms(new Date(now.getTime() - offs[k] * 37000)) }; });
    return o;
  }

  /* ------------------------------------------------------- 平常時 */
  function normal(now) {
    const h = now.getHours();
    const hourly = [];
    const icons = ['☀️', '☀️', '🌤️', '⛅', '⛅', '☁️'];
    for (let i = 1; i <= 6; i++) {
      const t = new Date(now.getTime() + i * 3600000);
      hourly.push({ time: `${pad(t.getHours())}時`, icon: icons[i - 1], temp: 9 + Math.round(Math.sin((h + i - 8) / 24 * Math.PI * 2) * 3), pop: [0, 0, 10, 10, 20, 20][i - 1] });
    }
    return {
      scenario: 'normal',
      level: 'normal',
      alerts: [],
      eew: { state: 'none', text: '緊急地震速報：なし（正常監視中）', maxIntensity: null },
      eewLine: { state: 'connected', text: '接続中（ダミー）' },
      monitor: { state: 'ok', text: '正常監視中' },
      tsunami: { state: 'none', text: 'なし（近畿沿岸・全国）' },
      kmoni: { epicenter: null, points: [] },
      quakes: [
        { time: hm(ago(now, 95)),   date: '', place: '和歌山県北部',   mag: 2.8, depth: 10, maxInt: '1' },
        { time: hm(ago(now, 410)),  date: '', place: '奈良県南部',     mag: 3.4, depth: 50, maxInt: '2' },
        { time: hm(ago(now, 1460)), date: '前日', place: '京都府南部', mag: 3.9, depth: 10, maxInt: '3' },
      ],
      quakeIntensity: {
        title: '京都府南部 M3.9 深さ10km',
        epicenter: { lat: 34.93, lon: 135.76 },
        points: [
          { name: '京都市伏見区', int: '3', lat: 34.936, lon: 135.761 },
          { name: '宇治市', int: '2', lat: 34.884, lon: 135.800 },
          { name: '奈良市', int: '2', lat: 34.685, lon: 135.805 },
          { name: '天理市', int: '1', lat: 34.597, lon: 135.837 },
          { name: '田原本町', int: '1', lat: 34.554, lon: 135.793 },
          { name: '橿原市', int: '1', lat: 34.509, lon: 135.793 },
        ],
      },
      rivers: makeRivers(now, {
        teragawa: [1.18, 1.22, 'flat', 'flat'],
        asukagawa: [0.46, 0.38, 'flat', 'down'],
        sogagawa: [0.85, 0.82, 'flat', 'flat'],
        yamatogawa: [1.32, 1.28, 'flat', 'flat'],
      }, 'ok'),
      riverUpdate: '10分毎更新（ダミー）',
      weather: {
        temp: 9.4, icon: '☀️', telop: '晴れ 北の風 やや強く',
        warnings: [],
        daily: [
          { day: '今日', icon: '☀️', hi: 11, lo: 1, pop: 10 },
          { day: '明日', icon: '🌤️', hi: 10, lo: 0, pop: 20 },
          { day: '明後日', icon: '☁️', hi: 9, lo: 2, pop: 40 },
        ],
        hourly,
      },
      radar: { cells: [] },
      fire: {
        activeCount: 1,
        outage: { area: '奈良県内', count: 0, state: 'none', text: '停電なし', regions: [] },
        incidents: [
          { kind: '救急', date: `${pad(now.getMonth() + 1)}/${pad(now.getDate())}`, time: hm(ago(now, 6)),   area: '田原本町阪手付近', text: '急病', state: 'active', isLocal: true },
          { kind: '火災', date: `${pad(now.getMonth() + 1)}/${pad(now.getDate())}`, time: hm(ago(now, 38)),  area: '橿原市土橋町付近', text: '車両火災', state: 'out', isLocal: false },
          { kind: '火災', date: `${pad(now.getMonth() + 1)}/${pad(now.getDate())}`, time: hm(ago(now, 102)), area: '大和郡山市小泉町付近', text: 'その他火災（枯草）', state: 'out', isLocal: false },
          { kind: '警戒', date: `${pad(now.getMonth() + 1)}/${pad(now.getDate())}`, time: hm(ago(now, 165)), area: '天理市川原城町付近', text: '警戒出動', state: 'done', isLocal: false },
        ],
        history: [
          { kind: '火災', date: `${pad(now.getMonth() + 1)}/${pad(now.getDate())}`, time: hm(ago(now, 38)),  area: '橿原市土橋町付近', text: '車両火災', state: 'out', isLocal: false },
          { kind: '火災', date: `${pad(now.getMonth() + 1)}/${pad(now.getDate())}`, time: hm(ago(now, 102)), area: '大和郡山市小泉町付近', text: 'その他火災（枯草）', state: 'out', isLocal: false },
          { kind: '警戒', date: `${pad(now.getMonth() + 1)}/${pad(now.getDate())}`, time: hm(ago(now, 165)), area: '天理市川原城町付近', text: '警戒出動', state: 'done', isLocal: false },
        ],
      },
      news: [
        { time: hm(ago(now, 12)), title: '【ダミー】近畿地方 あすは冬型の気圧配置 山沿いで雪の所も' },
        { time: hm(ago(now, 47)), title: '【ダミー】奈良県 年末の交通安全運動 きょうから始まる' },
        { time: hm(ago(now, 88)), title: '【ダミー】関西の主要駅 帰省ラッシュに向け臨時列車を発表' },
      ],
      traffic: [
        { name: '近鉄橿原線',     type: 'rail', state: 'normal', text: '平常通り運転しています', link: 'kintetsu' },
        { name: '近鉄田原本線',   type: 'rail', state: 'normal', text: '平常通り運転しています', link: 'kintetsu' },
        { name: '近鉄大阪線',     type: 'rail', state: 'normal', text: '平常通り運転しています', link: 'kintetsu' },
        { name: '近鉄奈良線',     type: 'rail', state: 'normal', text: '平常通り運転しています', link: 'kintetsu' },
        { name: 'JR大和路線',     type: 'rail', state: 'normal', text: '平常通り運転しています', link: 'jrwest' },
        { name: 'JR万葉まほろば線', type: 'rail', state: 'normal', text: '平常通り運転しています', link: 'jrwest' },
        { name: '京奈和道',       type: 'road', state: 'normal', text: '規制情報はありません', link: 'nexco' },
        { name: '西名阪道',       type: 'road', state: 'normal', text: '規制情報はありません', link: 'nexco' },
      ],
      aircraft: [
        { hex: '840a11', callsign: 'ANA21',   type: 'B788', alt: 9800, dist: 6.2,  bearing: 40,  route: '羽田→伊丹 進入', heli: false },
        { hex: '840b22', callsign: 'JAL2087', type: 'E190', alt: 4200, dist: 14.8, bearing: 300, route: '伊丹 進入', heli: false },
        { hex: '840c33', callsign: 'JA01NR',  type: 'AW139',alt: 450,  dist: 8.5,  bearing: 150, route: '奈良県防災ヘリ「やまと」', heli: true },
        { hex: '840d44', callsign: 'APJ125',  type: 'A320', alt: 7600, dist: 21.3, bearing: 230, route: '関空 出発', heli: false },
        { hex: '840e55', callsign: 'SKY103',  type: 'B738', alt: 11300,dist: 26.9, bearing: 80,  route: '神戸→羽田', heli: false },
      ],
      adsbInterval: '10秒',
      power: null,
      sources: sourcesAll(now, 'ok'),
    };
  }

  /* ------------------------------------------------------- 大雨特別警報 */
  function rain(now) {
    const d = normal(now);
    d.scenario = 'rain';
    d.level = 'critical';
    d.alerts = [
      { level: 'special', text: '【大雨特別警報】田原本町に大雨特別警報（浸水害・土砂災害）発表中 ― 命を守る行動を', link: 'jmaWarning' },
      { level: 'warning', text: '【氾濫危険情報】寺川・飛鳥川 氾濫危険水位を超過', link: 'river' },
    ];
    d.rivers = makeRivers(now, {
      teragawa:   [1.20, 4.25, 'surge', 'up'], // danger (> 4.00)
      asukagawa:  [0.65, 2.92, 'surge', 'up'], // danger (> 2.70)
      sogagawa:   [1.05, 3.35, 'surge', 'up'], // evacuation (> 3.20)
      yamatogawa: [1.55, 4.10, 'rise',  'up'], // caution (> 3.50)
    }, 'ok');
    d.riverUpdate = '臨時：5分毎更新（ダミー）';
    d.weather = {
      temp: 14.2, icon: '⛈️', telop: '猛烈な雨 1時間 90mm 南東の風 強く',
      warnings: [
        { name: '大雨特別警報', level: 'special' },
        { name: '洪水警報', level: 'warning' },
        { name: '暴風警報', level: 'warning' },
        { name: '雷注意報', level: 'advisory' },
        { name: '強風注意報', level: 'advisory' },
      ],
      daily: [
        { day: '今日', icon: '⛈️', hi: 16, lo: 12, pop: 100 },
        { day: '明日', icon: '🌧️', hi: 15, lo: 11, pop: 90 },
        { day: '明後日', icon: '☁️', hi: 13, lo: 8, pop: 50 },
      ],
      hourly: d.weather.hourly.map((x, i) => Object.assign(x, { icon: i < 4 ? '⛈️' : '🌧️', temp: 14 - Math.floor(i / 2), pop: i < 4 ? 100 : 90 })),
    };
    d.radar = {
      cells: [
        { lat: 34.48, lon: 135.70, r: 9, intensity: 80, vx: 0.012, vy: 0.009 },
        { lat: 34.52, lon: 135.76, r: 7, intensity: 50, vx: 0.012, vy: 0.009 },
        { lat: 34.58, lon: 135.82, r: 11, intensity: 30, vx: 0.012, vy: 0.009 },
        { lat: 34.46, lon: 135.86, r: 8, intensity: 20, vx: 0.012, vy: 0.009 },
        { lat: 34.62, lon: 135.70, r: 6, intensity: 10, vx: 0.012, vy: 0.009 },
      ],
    };
    d.fire.activeCount = 7;
    d.fire.outage = {
      area: '奈良県内',
      count: 450,
      state: 'outage',
      text: '奈良県内 3地域 計450軒 停電中',
      regions: [
        { municipality: '田原本町', area_detail: '千代付近', count: 120, status_text: '復旧作業中' },
        { municipality: '橿原市',   area_detail: '今井町付近', count: 210, status_text: '原因調査中' },
        { municipality: '桜井市',   area_detail: '三輪付近', count: 120, status_text: '復旧作業中' },
      ],
    };
    d.fire.incidents = [
      { kind: '救助', time: hm(ago(now, 4)),  area: '田原本町 八尾', text: '浸水による孤立 救助要請', state: 'active' },
      { kind: '警戒', time: hm(ago(now, 9)),  area: '田原本町 阪手', text: '寺川 越水警戒', state: 'active' },
      { kind: '救急', time: hm(ago(now, 15)), area: '川西町 結崎', text: '転倒負傷', state: 'active' },
      { kind: '警戒', time: hm(ago(now, 27)), area: '橿原市 曽我町', text: '飛鳥川 堤防点検', state: 'active' },
    ];
    d.news = [
      { time: hm(ago(now, 2)),  title: '【ダミー】奈良県に大雨特別警報 気象庁「重大な災害がすでに発生している可能性」' },
      { time: hm(ago(now, 10)), title: '【ダミー】寺川・飛鳥川で氾濫危険水位超え 田原本町が緊急安全確保' },
      { time: hm(ago(now, 21)), title: '【ダミー】近鉄・JR 奈良県内の全線で運転見合わせ' },
    ];
    d.traffic = [
      { name: '近鉄橿原線',     type: 'rail', state: 'stop',  text: '大雨のため全線で運転見合わせ', link: 'kintetsu' },
      { name: '近鉄田原本線',   type: 'rail', state: 'stop',  text: '大雨のため全線で運転見合わせ', link: 'kintetsu' },
      { name: '近鉄大阪線',     type: 'rail', state: 'stop',  text: '大和八木〜名張 運転見合わせ', link: 'kintetsu' },
      { name: '近鉄奈良線',     type: 'rail', state: 'delay', text: '大雨の影響で遅延（最大40分）', link: 'kintetsu' },
      { name: 'JR大和路線',     type: 'rail', state: 'stop',  text: '王寺〜加茂 運転見合わせ', link: 'jrwest' },
      { name: 'JR万葉まほろば線', type: 'rail', state: 'stop',  text: '全線で運転見合わせ', link: 'jrwest' },
      { name: '京奈和道',       type: 'road', state: 'stop',  text: '御所南IC〜郡山下ツ道JCT 雨量規制 通行止', link: 'nexco' },
      { name: '西名阪道',       type: 'road', state: 'stop',  text: '香芝IC〜天理IC 雨量規制 通行止', link: 'nexco' },
    ];
    d.aircraft = [
      { hex: '840c33', callsign: 'JA01NR',  type: 'AW139', alt: 300, dist: 3.1,  bearing: 200, route: '奈良県防災ヘリ「やまと」', heli: true },
      { hex: '840f66', callsign: 'JA11FD',  type: 'AW139', alt: 520, dist: 11.4, bearing: 280, route: '大阪市消防ヘリ「おおさか」', heli: true },
      { hex: '841077', callsign: 'JA6982',  type: 'EC135', alt: 650, dist: 17.9, bearing: 20,  route: '報道ヘリ', heli: false },
    ];
    d.power = { charging: false, level: 0.62 };
    d.sources = sourcesAll(now, 'ok');
    ['weather', 'river', 'fire', 'outage', 'traffic', 'news'].forEach((k) => { d.sources[k].status = 'alert'; });
    return d;
  }

  /* ------------------------------------------------------- 緊急地震速報 */
  function quake(now) {
    const d = normal(now);
    d.scenario = 'quake';
    d.level = 'critical';
    d.alerts = [
      { level: 'eew', text: '【緊急地震速報（警報）】奈良県北部で地震 強い揺れに警戒 ― 最大予測震度5強', link: 'jmaEew' },
    ];
    d.eew = {
      id: 'demo-quake-1',
      state: 'warning',
      text: '緊急地震速報（警報）奈良県北部 M6.4 最大予測震度5強',
      maxIntensity: '5強',
      homeIntensity: '5弱',
      isHomeTarget: true,
      etaSec: 18,
      place: '奈良県北部',
      mag: 'M6.4',
      epicenter: '奈良県北部',
      depth: 10,
    };
    d.monitor = { state: 'alert', text: '強震警戒中' };
    d.kmoni = {
      epicenter: { lat: 34.62, lon: 135.85 },
      points: [
        { lat: 34.62, lon: 135.85, int: '5強' }, { lat: 34.55, lon: 135.79, int: '5弱' }, { lat: 34.68, lon: 135.80, int: '5弱' },
        { lat: 34.70, lon: 135.50, int: '4' }, { lat: 34.98, lon: 135.76, int: '4' }, { lat: 34.23, lon: 135.17, int: '3' },
        { lat: 34.69, lon: 135.19, int: '3' }, { lat: 35.18, lon: 136.90, int: '2' }, { lat: 34.73, lon: 136.51, int: '4' },
        { lat: 35.02, lon: 135.86, int: '3' }, { lat: 33.73, lon: 135.99, int: '2' }, { lat: 34.34, lon: 134.04, int: '1' },
        { lat: 35.47, lon: 133.05, int: '1' }, { lat: 35.68, lon: 139.76, int: '0' },
      ],
    };
    d.quakes = [
      { time: hm(ago(now, 1)), date: '', place: '奈良県北部（速報）', mag: 6.4, depth: 10, maxInt: '5強' },
      { time: hm(ago(now, 95)), date: '', place: '和歌山県北部', mag: 2.8, depth: 10, maxInt: '1' },
      { time: hm(ago(now, 410)), date: '', place: '奈良県南部', mag: 3.4, depth: 50, maxInt: '2' },
    ];
    d.quakeIntensity = {
      title: '奈良県北部 M6.4 深さ10km（速報）',
      epicenter: { lat: 34.62, lon: 135.85 },
      points: [
        { name: '天理市', int: '5強', lat: 34.597, lon: 135.837 },
        { name: '奈良市', int: '5弱', lat: 34.685, lon: 135.805 },
        { name: '田原本町', int: '5弱', lat: 34.554, lon: 135.793 },
        { name: '桜井市', int: '5弱', lat: 34.519, lon: 135.843 },
        { name: '橿原市', int: '4', lat: 34.509, lon: 135.793 },
        { name: '大和郡山市', int: '4', lat: 34.649, lon: 135.783 },
        { name: '王寺町', int: '4', lat: 34.597, lon: 135.706 },
        { name: '大和高田市', int: '4', lat: 34.515, lon: 135.737 },
      ],
    };
    d.defaultTab = 'quake';
    d.news = [
      { time: hm(ago(now, 1)), title: '【ダミー】緊急地震速報 奈良県で強い揺れ 身の安全を確保してください' },
      { time: hm(ago(now, 12)), title: d.news[0].title },
      { time: hm(ago(now, 47)), title: d.news[1].title },
    ];
    d.traffic = d.traffic.map((t) => Object.assign(t, t.type === 'rail'
      ? { state: 'stop', text: '地震のため運転見合わせ・安全確認中' }
      : { state: 'delay', text: '地震のため速度規制・点検中' }));
    d.sources.eew.status = 'alert';
    d.sources.intensity.status = 'alert';
    d.sources.traffic.status = 'alert';
    return d;
  }

  /* ------------------------------------------------------- 津波警報 */
  function tsunami(now) {
    const d = normal(now);
    d.scenario = 'tsunami';
    d.level = 'critical';
    d.alerts = [
      { level: 'tsunami', text: '【津波警報】和歌山県・大阪府・兵庫県瀬戸内海沿岸に津波警報 ― 沿岸部の方は直ちに高台へ避難', link: 'jmaTsunami' },
    ];
    d.tsunami = { state: 'warning', text: '津波警報（近畿沿岸）' };
    d.monitor = { state: 'alert', text: '津波警戒中' };
    d.eew = { state: 'none', text: '緊急地震速報：なし（津波警報発表中・正常監視中）', maxIntensity: null };
    d.kmoni = {
      epicenter: { lat: 33.4, lon: 135.6 },
      points: [
        { lat: 33.73, lon: 135.99, int: '4' }, { lat: 34.23, lon: 135.17, int: '4' }, { lat: 34.55, lon: 135.79, int: '3' },
        { lat: 34.70, lon: 135.50, int: '3' }, { lat: 33.56, lon: 133.53, int: '3' }, { lat: 34.07, lon: 134.55, int: '3' },
        { lat: 34.73, lon: 136.51, int: '2' }, { lat: 35.18, lon: 136.90, int: '2' },
      ],
    };
    d.quakes = [
      { time: hm(ago(now, 6)), date: '', place: '紀伊半島沖', mag: 7.6, depth: 20, maxInt: '4' },
      { time: hm(ago(now, 95)), date: '', place: '和歌山県北部', mag: 2.8, depth: 10, maxInt: '1' },
      { time: hm(ago(now, 410)), date: '', place: '奈良県南部', mag: 3.4, depth: 50, maxInt: '2' },
    ];
    d.quakeIntensity = {
      title: '紀伊半島沖 M7.6 深さ20km',
      epicenter: { lat: 33.4, lon: 135.6 },
      points: [
        { name: '田原本町', int: '3', lat: 34.554, lon: 135.793 },
        { name: '奈良市', int: '3', lat: 34.685, lon: 135.805 },
        { name: '橿原市', int: '3', lat: 34.509, lon: 135.793 },
        { name: '五條市', int: '3', lat: 34.352, lon: 135.694 },
        { name: '十津川村', int: '4', lat: 33.989, lon: 135.792 },
      ],
    };
    d.news = [
      { time: hm(ago(now, 3)), title: '【ダミー】近畿沿岸に津波警報 予想される津波の高さ3m 直ちに避難を' },
      { time: hm(ago(now, 6)), title: '【ダミー】紀伊半島沖でM7.6の地震 奈良県で震度3' },
      { time: hm(ago(now, 47)), title: d.news[1].title },
    ];
    d.traffic[4] = Object.assign(d.traffic[4], { state: 'delay', text: '地震の影響で一部列車に遅れ' });
    d.traffic[2] = Object.assign(d.traffic[2], { state: 'delay', text: '安全確認のため遅延' });
    d.sources.eew.status = 'alert';
    d.sources.intensity.status = 'alert';
    return d;
  }

  /* ------------------------------------------------------- 取得エラー（河川欠測含む） */
  function error(now) {
    const d = normal(now);
    d.scenario = 'error';
    d.rivers = makeRivers(now, {
      teragawa: 'error',
      asukagawa: 'error',
      sogagawa: 'error',
      yamatogawa: 'error',
    }, 'error');
    d.riverUpdate = '取得エラー（欠測）';
    ['river', 'aircraft', 'news', 'outage'].forEach((k) => {
      d.sources[k] = { status: 'error', time: hms(ago(now, 23)) };
    });
    d.eewLine = { state: 'reconnecting', text: '再接続中…' };
    return d;
  }

  const SCENARIOS = { normal, rain, quake, tsunami, error };

  global.MockData = {
    SCENARIOS: Object.keys(SCENARIOS),
    RIVER_STATIONS,
    riverLevel,
    get(name, now) {
      const fn = SCENARIOS[name] || normal;
      return clone(fn(now || new Date()));
    },
  };
})(window);
