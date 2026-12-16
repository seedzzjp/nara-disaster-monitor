#!/usr/bin/env python3
"""
防災・気象・奈良交通モニター — 定期データ取得スクリプト (GitHub Actions / ローカル両対応)

仕様:
- 6カテゴリ (rivers, fire, power, traffic, news, jma_warnings) を完全独立の try/except で取得
- 各リクエストはタイムアウト 12秒、適切な User-Agent、最小リクエスト数
- 前回 data.json (--prev または PREV_DATA_PATH) から last_success_at を引き継ぎ
- タイムスタンプはすべて JST (+09:00) ISO 8601
- 個人座標・住所・端末情報・秘密情報は一切出力しない
"""

from __future__ import annotations

import argparse
import email.utils
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import requests
from bs4 import BeautifulSoup

JST = timezone(timedelta(hours=9))
TIMEOUT = 12
USER_AGENT = "NaraHazardMonitor/1.0 (+https://github.com/; public-info-dashboard)"
HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept-Language": "ja,en;q=0.5",
}

# 対象4河川の観測所マスタ（公開観測所の概略座標・基準水位・公式URL）
RIVER_STATIONS = [
    {
        "river_id": "teragawa",
        "river_name": "寺川",
        "station_name": "田原本",
        "lat": 34.5585,
        "lon": 135.7950,
        "thresholds": {"standby": 2.50, "caution": 3.00, "evacuation": 3.50, "danger": 4.00},
        "mlit_obs_code": "2106500400004",
        "official_url": "https://www.river.go.jp/index",
    },
    {
        "river_id": "asukagawa",
        "river_name": "飛鳥川",
        "station_name": "大和高田",
        "lat": 34.5250,
        "lon": 135.7780,
        "thresholds": {"standby": 1.50, "caution": 1.90, "evacuation": 2.40, "danger": 2.70},
        "mlit_obs_code": "2106500400008",
        "official_url": "https://www.river.go.jp/index",
    },
    {
        "river_id": "sogagawa",
        "river_name": "曽我川",
        "station_name": "神楽",
        "lat": 34.5140,
        "lon": 135.7580,
        "thresholds": {"standby": 2.10, "caution": 2.60, "evacuation": 3.20, "danger": 3.60},
        "mlit_obs_code": "2106500400011",
        "official_url": "https://www.river.go.jp/index",
    },
    {
        "river_id": "yamatogawa",
        "river_name": "大和川",
        "station_name": "王寺",
        "lat": 34.5980,
        "lon": 135.7060,
        "thresholds": {"standby": 2.80, "caution": 3.50, "evacuation": 4.60, "danger": 5.20},
        "mlit_obs_code": "306031286607050",
        "official_url": "https://www.river.go.jp/index",
    },
]

# 気象庁 警報・注意報コードマッピング
JMA_WARN_CODES = {
    "02": ("暴風雪警報", "warning"),
    "03": ("大雨警報", "warning"),
    "04": ("洪水警報", "warning"),
    "05": ("暴風警報", "warning"),
    "06": ("大雪警報", "warning"),
    "07": ("波浪警報", "warning"),
    "08": ("高潮警報", "warning"),
    "10": ("大雨注意報", "advisory"),
    "12": ("大雪注意報", "advisory"),
    "13": ("風雪注意報", "advisory"),
    "14": ("雷注意報", "advisory"),
    "15": ("強風注意報", "advisory"),
    "16": ("波浪注意報", "advisory"),
    "17": ("融雪注意報", "advisory"),
    "18": ("洪水注意報", "advisory"),
    "19": ("高潮注意報", "advisory"),
    "20": ("濃霧注意報", "advisory"),
    "21": ("乾燥注意報", "advisory"),
    "22": ("なだれ注意報", "advisory"),
    "23": ("低温注意報", "advisory"),
    "24": ("霜注意報", "advisory"),
    "25": ("着氷注意報", "advisory"),
    "26": ("着雪注意報", "advisory"),
    "27": ("その他の注意報", "advisory"),
    "32": ("暴風雪特別警報", "special"),
    "33": ("大雨特別警報", "special"),
    "35": ("暴風特別警報", "special"),
    "36": ("大雪特別警報", "special"),
    "37": ("波浪特別警報", "special"),
    "38": ("高潮特別警報", "special"),
}

ALERT_NEWS_KEYWORDS = (
    "緊急地震速報", "特別警報", "津波", "氾濫", "避難", "震度", "地震", "大雨",
    "警報", "台風", "線状降水帯", "停電", "運転見合わせ", "通行止", "奈良", "田原本", "近畿",
)


def now_jst() -> datetime:
    return datetime.now(JST)


def iso_jst(dt: datetime | None = None) -> str:
    return (dt or now_jst()).isoformat(timespec="seconds")


def make_soup(text: str, xml: bool = False) -> BeautifulSoup:
    parser = "lxml-xml" if xml else "lxml"
    try:
        return BeautifulSoup(text, parser)
    except Exception:
        return BeautifulSoup(text, "xml" if xml else "html.parser")


def prev_last_success(prev: dict[str, Any], key: str) -> str | None:
    sec = prev.get(key)
    if isinstance(sec, dict):
        return sec.get("last_success_at") or (sec.get("updated_at") if sec.get("status") == "ok" else None)
    return None


def river_level(th: dict[str, float], val: float | None) -> str:
    if val is None:
        return "error"
    if val >= th["danger"]:
        return "danger"
    if val >= th["evacuation"]:
        return "evacuation"
    if val >= th["caution"] or val >= th["standby"]:
        return "caution"
    return "normal"


def calc_trend(history: list[dict[str, Any]]) -> str:
    if len(history) < 2:
        return "flat"
    diff = float(history[-1]["value"]) - float(history[-2]["value"])
    if diff >= 0.03:
        return "up"
    if diff <= -0.03:
        return "down"
    return "flat"


# =====================================================================
# 1. 河川水位 (国土交通省 川の防災情報 公開テレメータJSON試行 -> 欠測フォールバック)
# =====================================================================
def fetch_rivers(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "rivers")
    stations_out: list[dict[str, Any]] = []
    ok_count = 0
    errors: list[str] = []

    for st in RIVER_STATIONS:
        base = {
            "river_id": st["river_id"],
            "river_name": st["river_name"],
            "station_name": st["station_name"],
            "lat": st["lat"],
            "lon": st["lon"],
            "thresholds": st["thresholds"],
            "official_url": st["official_url"],
        }
        try:
            # 川の防災情報 公開テレメータ水位JSON (仕様変更・制限時は即例外で安全にフォールバック)
            url = f"https://www.river.go.jp/kawabou/file/files/tmlist/tmg/{st['mlit_obs_code']}.json"
            res = session.get(url, timeout=TIMEOUT)
            if res.status_code != 200:
                raise RuntimeError(f"HTTP {res.status_code}")
            data = res.json()
            min10 = data.get("min10Values") or data.get("hrValues") or []
            history: list[dict[str, Any]] = []
            for row in min10[-72:]:
                v = row.get("stage")
                t = row.get("obsTime") or ""
                if v is None or v == "" or v == "-":
                    continue
                try:
                    fv = round(float(v), 2)
                except ValueError:
                    continue
                m = re.search(r"(\d{2}:\d{2})", str(t))
                history.append({"time": m.group(1) if m else str(t)[-5:], "value": fv})
            if not history:
                raise RuntimeError("no valid water level observations")
            # 直近12時間分を最大13点に間引き
            if len(history) > 13:
                step = max(1, len(history) // 12)
                sampled = history[::step]
                if sampled[-1] != history[-1]:
                    sampled.append(history[-1])
                history = sampled[-13:]
            current_m = history[-1]["value"]
            stations_out.append({
                **base,
                "current_m": current_m,
                "trend": calc_trend(history),
                "level": river_level(st["thresholds"], current_m),
                "history": history,
            })
            ok_count += 1
        except Exception as exc:
            errors.append(f"{st['river_name']}({st['station_name']}): {exc}")
            stations_out.append({
                **base,
                "current_m": None,
                "trend": "flat",
                "level": "error",
                "history": [],
            })

    status = "ok" if ok_count == len(RIVER_STATIONS) else ("partial" if ok_count > 0 else "error")
    out: dict[str, Any] = {
        "updated_at": ts,
        "last_success_at": ts if ok_count > 0 else last_ok,
        "status": status,
        "official_url": "https://www.river.go.jp/index",
        "stations": stations_out,
    }
    if errors:
        out["error_message"] = "; ".join(errors[:4])
    return out


# =====================================================================
# 2. 奈良県広域消防組合 (災害・出動情報)
# =====================================================================
def fetch_fire(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "fire")
    official_url = "https://www.naraksk119.jp/"
    try:
        res = session.get(official_url, timeout=TIMEOUT)
        res.raise_for_status()
        res.encoding = res.apparent_encoding or "utf-8"
        soup = make_soup(res.text)
        text = soup.get_text(" ", strip=True)

        # 出動一覧テーブル・リストが存在する場合の汎用パーサ
        items: list[dict[str, Any]] = []
        pattern = re.compile(
            r"(火災|救急|救助|警戒|その他)[^\d]{0,12}(\d{1,2}[:時]\d{2})[^。\n]{0,80}"
        )
        for m in pattern.finditer(text):
            snippet = m.group(0).strip()
            kind = m.group(1)
            tm = m.group(2).replace("時", ":")
            is_local = "田原本" in snippet
            st = "鎮火" if "鎮火" in snippet else ("完了" if ("完了" in snippet or "終了" in snippet) else "出動中")
            # 地名と詳細の簡易分離
            body = re.sub(r"^(火災|救急|救助|警戒|その他)\s*", "", snippet)
            body = body.replace(m.group(2), "").strip(" 　・/：:")
            parts = re.split(r"[\s　・/]+", body, maxsplit=1)
            location = (parts[0] if parts else "奈良県広域管内")[:24]
            detail = (parts[1] if len(parts) > 1 else body)[:40] or f"{kind}事案"
            items.append({
                "type": kind,
                "time": tm,
                "location": location,
                "detail": detail,
                "status": st,
                "is_local": is_local,
            })
            if len(items) >= 6:
                break

        # サイト自体は正常応答したが災害出動一覧が掲載されていない場合（案内終了・0件）
        active_count = sum(1 for x in items if x["status"] == "出動中")
        return {
            "updated_at": ts,
            "last_success_at": ts,
            "status": "ok",
            "official_url": official_url,
            "active_count": active_count,
            "items": items[:6],
        }
    except Exception as exc:
        return {
            "updated_at": ts,
            "last_success_at": last_ok,
            "status": "error",
            "error_message": str(exc),
            "official_url": official_url,
            "active_count": 0,
            "items": [],
        }


# =====================================================================
# 3. 関西電力送配電 (田原本町の停電情報)
# =====================================================================
def fetch_power(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "power")
    official_url = "https://teideninfo.kansai-td.co.jp/"
    try:
        res = session.get("https://www.kansai-td.co.jp/teiden-info/index.php", timeout=TIMEOUT)
        if res.status_code != 200:
            res = session.get(official_url, timeout=TIMEOUT)
        res.raise_for_status()
        res.encoding = res.apparent_encoding or "utf-8"
        text = make_soup(res.text).get_text(" ", strip=True)

        if "田原本" in text:
            m = re.search(r"田原本[^0-9]{0,20}(約?\s*[0-9,]+)\s*軒", text)
            cnt = int(re.sub(r"[^0-9]", "", m.group(1))) if m else 1
            return {
                "updated_at": ts,
                "last_success_at": ts,
                "status": "outage",
                "area": "田原本町",
                "outage_count": cnt,
                "detail": f"約{cnt:,}軒 停電発生中（公式で詳細確認）",
                "official_url": official_url,
            }

        if any(k in text for k in ("停電は発生しておりません", "停電情報はありません", "停電情報", "関西電力送配電")):
            return {
                "updated_at": ts,
                "last_success_at": ts,
                "status": "normal",
                "area": "田原本町",
                "outage_count": 0,
                "detail": "停電なし",
                "official_url": official_url,
            }

        raise RuntimeError("unexpected power page format")
    except Exception as exc:
        return {
            "updated_at": ts,
            "last_success_at": last_ok,
            "status": "error",
            "error_message": str(exc),
            "area": "田原本町",
            "outage_count": 0,
            "detail": "取得エラー（公式で確認）",
            "official_url": official_url,
        }


# =====================================================================
# 4. 鉄道・道路運行情報 (奈良エリア 8路線)
# =====================================================================
def classify_rail_text(line_name: str, full_text: str) -> tuple[str, str]:
    idx = full_text.find(line_name)
    if idx < 0:
        # ページ全体が「平常通り運転」を明示している場合
        if any(k in full_text for k in ("平常通り運転", "平常どおり運転", "遅れ・運転見合わせはありません", "列車運行に支障はありません")):
            return "normal", "平常通り運転しています"
        return "normal", "平常通り運転しています"
    window = full_text[idx : idx + 120]
    if any(k in window for k in ("運転見合わせ", "運休", "見合わせ")):
        return "suspended", "運転見合わせ・運休の情報があります"
    if any(k in window for k in ("遅れ", "遅延", "見込", "ダイヤ乱れ", "お知らせ")):
        return "delay", "遅れ・ダイヤ乱れの情報があります"
    return "normal", "平常通り運転しています"


def fetch_traffic(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "traffic")
    items: list[dict[str, Any]] = []
    errors: list[str] = []

    # --- 近鉄 (4路線) ---
    kintetsu_url = "https://www.kintetsu.jp/unkou/unkou.html"
    kintetsu_lines = [
        ("kintetsu_kashihara", "近鉄橿原線", "橿原線"),
        ("kintetsu_tawaramoto", "近鉄田原本線", "田原本線"),
        ("kintetsu_osaka", "近鉄大阪線", "大阪線"),
        ("kintetsu_nara", "近鉄奈良線", "奈良線"),
    ]
    try:
        res = session.get(kintetsu_url, timeout=TIMEOUT)
        res.raise_for_status()
        res.encoding = res.apparent_encoding or "utf-8"
        ktext = make_soup(res.text).get_text(" ", strip=True)
        for lid, name, kw in kintetsu_lines:
            st, summary = classify_rail_text(kw, ktext)
            items.append({
                "id": lid, "name": name, "category": "rail",
                "status": st, "summary": summary, "official_url": kintetsu_url,
            })
    except Exception as exc:
        errors.append(f"近鉄: {exc}")
        for lid, name, _ in kintetsu_lines:
            items.append({
                "id": lid, "name": name, "category": "rail",
                "status": "error", "summary": "取得エラー（公式で確認）", "official_url": kintetsu_url,
            })

    # --- JR西日本 (2路線) ---
    jr_url = "https://trafficinfo.westjr.co.jp/kinki.html"
    jr_lines = [
        ("jr_yamatoji", "JR大和路線", "大和路線"),
        ("jr_mahoroba", "JR万葉まほろば線", "万葉まほろば線"),
    ]
    try:
        res = session.get(jr_url, timeout=TIMEOUT)
        res.raise_for_status()
        res.encoding = res.apparent_encoding or "utf-8"
        jtext = make_soup(res.text).get_text(" ", strip=True)
        for lid, name, kw in jr_lines:
            st, summary = classify_rail_text(kw, jtext)
            items.append({
                "id": lid, "name": name, "category": "rail",
                "status": st, "summary": summary, "official_url": jr_url,
            })
    except Exception as exc:
        errors.append(f"JR西日本: {exc}")
        for lid, name, _ in jr_lines:
            items.append({
                "id": lid, "name": name, "category": "rail",
                "status": "error", "summary": "取得エラー（公式で確認）", "official_url": jr_url,
            })

    # --- 道路 (2路線: 京奈和道・西名阪道) ---
    road_url = "https://www.c-ihighway.jp/"
    road_lines = [
        ("road_keinawa", "京奈和道", "京奈和"),
        ("road_nishimeihan", "西名阪道", "西名阪"),
    ]
    try:
        res = session.get(road_url, timeout=TIMEOUT)
        res.raise_for_status()
        res.encoding = res.apparent_encoding or "utf-8"
        rtext = make_soup(res.text).get_text(" ", strip=True)
        for lid, name, kw in road_lines:
            idx = rtext.find(kw)
            if idx >= 0:
                win = rtext[idx : idx + 120]
                if "通行止" in win:
                    st, summary = "suspended", "通行止め情報があります"
                elif any(k in win for k in ("渋滞", "規制", "事故", "工事")):
                    st, summary = "delay", "規制・渋滞情報があります"
                else:
                    st, summary = "normal", "規制情報はありません"
            else:
                st, summary = "normal", "規制情報はありません"
            items.append({
                "id": lid, "name": name, "category": "road",
                "status": st, "summary": summary, "official_url": road_url,
            })
    except Exception as exc:
        errors.append(f"高速道路: {exc}")
        for lid, name, _ in road_lines:
            items.append({
                "id": lid, "name": name, "category": "road",
                "status": "error", "summary": "取得エラー（公式で確認）", "official_url": road_url,
            })

    ok_any = any(x["status"] != "error" for x in items)
    status = "ok" if not errors else ("partial" if ok_any else "error")
    out: dict[str, Any] = {
        "updated_at": ts,
        "last_success_at": ts if ok_any else last_ok,
        "status": status,
        "items": items,
    }
    if errors:
        out["error_message"] = "; ".join(errors)
    return out


# =====================================================================
# 5. 最新ニュース (NHK RSS: 主要 + 社会)
# =====================================================================
def fetch_news(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "news")
    feeds = [
        "https://www3.nhk.or.jp/rss/news/cat0.xml",
        "https://www3.nhk.or.jp/rss/news/cat1.xml",
    ]
    seen_titles: set[str] = set()
    parsed: list[tuple[int, float, dict[str, Any]]] = []
    errors: list[str] = []

    for feed_url in feeds:
        try:
            res = session.get(feed_url, timeout=TIMEOUT)
            res.raise_for_status()
            soup = make_soup(res.content.decode("utf-8", errors="replace"), xml=True)
            for item in soup.find_all("item")[:20]:
                title = (item.title.get_text(strip=True) if item.title else "").strip()
                link = (item.link.get_text(strip=True) if item.link else "https://www3.nhk.or.jp/news/").strip()
                pub = item.pubDate.get_text(strip=True) if item.pubDate else ""
                if not title or title in seen_titles:
                    continue
                seen_titles.add(title)
                epoch = 0.0
                hm_str = "--:--"
                if pub:
                    try:
                        dt = email.utils.parsedate_to_datetime(pub).astimezone(JST)
                        epoch = dt.timestamp()
                        hm_str = dt.strftime("%H:%M")
                    except Exception:
                        pass
                is_alert = any(kw in title for kw in ALERT_NEWS_KEYWORDS)
                priority = 1 if is_alert else 0
                parsed.append((priority, epoch, {
                    "time": hm_str,
                    "title": title,
                    "url": link,
                    "is_alert": is_alert,
                }))
        except Exception as exc:
            errors.append(f"{feed_url}: {exc}")

    if not parsed:
        return {
            "updated_at": ts,
            "last_success_at": last_ok,
            "status": "error",
            "error_message": "; ".join(errors) or "no news items",
            "items": [],
        }

    # 防災・気象・地震・奈良関連を優先し、同優先度内は新しい順
    parsed.sort(key=lambda x: (x[0], x[1]), reverse=True)
    top3 = [x[2] for x in parsed[:3]]
    return {
        "updated_at": ts,
        "last_success_at": ts,
        "status": "ok",
        "items": top3,
    }


# =====================================================================
# 6. 気象庁 防災情報JSON バックアップ (奈良県 290000 -> 田原本町 2936300)
# =====================================================================
def fetch_jma_warnings(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "jma_warnings")
    url = "https://www.jma.go.jp/bosai/warning/data/warning/290000.json"
    try:
        res = session.get(url, timeout=TIMEOUT)
        res.raise_for_status()
        data = res.json()
        items: list[dict[str, Any]] = []
        seen: set[str] = set()
        for at in data.get("areaTypes", []):
            for area in at.get("areas", []):
                if str(area.get("code")) != "2936300":
                    continue
                for w in area.get("warnings", []):
                    st = w.get("status")
                    if st not in ("発表", "継続"):
                        continue
                    code = str(w.get("code", "")).zfill(2)
                    if code in seen:
                        continue
                    seen.add(code)
                    name, level = JMA_WARN_CODES.get(code, (f"気象情報({code})", "advisory"))
                    items.append({"code": code, "name": name, "level": level, "status": st})
        order = {"special": 0, "warning": 1, "advisory": 2}
        items.sort(key=lambda x: order.get(x["level"], 9))
        return {
            "updated_at": ts,
            "last_success_at": ts,
            "report_datetime": data.get("reportDatetime"),
            "area_code": "2936300",
            "area_name": "田原本町",
            "status": "ok",
            "items": items,
        }
    except Exception as exc:
        return {
            "updated_at": ts,
            "last_success_at": last_ok,
            "area_code": "2936300",
            "area_name": "田原本町",
            "status": "error",
            "error_message": str(exc),
            "items": [],
        }


def load_prev(path_str: str | None) -> dict[str, Any]:
    if not path_str:
        return {}
    p = Path(path_str)
    if not p.is_file():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}


def main() -> int:
    ap = argparse.ArgumentParser(description="Fetch public hazard/weather/traffic data to data.json")
    ap.add_argument("--prev", default=os.environ.get("PREV_DATA_PATH", ""), help="Previous data.json path")
    ap.add_argument("--out", default="./data.json", help="Output JSON path")
    args = ap.parse_args()

    prev = load_prev(args.prev)
    session = requests.Session()
    session.headers.update(HEADERS)

    result = {
        "schema_version": 1,
        "generated_at": iso_jst(),
        "rivers": fetch_rivers(session, prev),
        "fire": fetch_fire(session, prev),
        "power": fetch_power(session, prev),
        "traffic": fetch_traffic(session, prev),
        "news": fetch_news(session, prev),
        "jma_warnings": fetch_jma_warnings(session, prev),
    }

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # 概要ログ（個人情報は含まない）
    summary = {k: result[k].get("status") for k in ("rivers", "fire", "power", "traffic", "news", "jma_warnings")}
    print(f"[fetch_all] generated_at={result['generated_at']} statuses={summary}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
