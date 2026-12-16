#!/usr/bin/env python3
"""
防災・気象・奈良交通モニター — 定期データ取得スクリプト (GitHub Actions / ローカル両対応)

取得対象 (7カテゴリ):
  1. rivers       : 奈良県河川情報システム (寺川・秦庄 / 飛鳥川・今井 / 曽我川・曽我 / 大和川・藤井)
  2. fire         : 奈良県広域消防組合
  3. power        : 関西電力送配電 (田原本町)
  4. traffic      : 近鉄 (4路線) / JR西日本 (2路線) / Yahoo!道路交通情報・JARTIC (京奈和道・西名阪道)
  5. news         : NHKニュース公式RSS (www.nhk.or.jp) -> 遅延・停止時は Yahoo!ニュースRSS フォールバック
  6. jma_warnings : 気象庁 防災情報JSON (奈良県 290000 -> 田原本町 2936300)
  7. aircraft     : 奈良上空 ADS-B スナップショット (api.adsb.lol -> opendata.adsb.fi -> OpenSky)

プライバシー方針:
  - 広域代表値 (34.55, 135.79) 以外の個人座標・住所・秘密情報は一切出力しない
"""

from __future__ import annotations

import argparse
import email.utils
import json
import os
import re
import ssl
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter

JST = timezone(timedelta(hours=9))
TIMEOUT = 12
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
HEADERS = {
    "User-Agent": USER_AGENT,
    "Accept-Language": "ja,en;q=0.5",
}

# 公開代表座標（田原本町役場付近・小数点2桁丸め、ADS-B取得用）
REP_LAT = 34.55
REP_LON = 135.79


class LegacyTLSAdapter(HTTPAdapter):
    """奈良県河川情報システム等の旧TLS暗号スイート対応アダプタ"""

    def init_poolmanager(self, *args: Any, **kwargs: Any) -> Any:
        ctx = ssl.create_default_context()
        ctx.set_ciphers("DEFAULT:@SECLEVEL=1")
        kwargs["ssl_context"] = ctx
        return super().init_poolmanager(*args, **kwargs)


# 対象4河川の公式テレメータ観測所マスタ（奈良県河川情報システム実測局）
RIVER_STATIONS = [
    {
        "river_id": "teragawa",
        "river_name": "寺川",
        "station_name": "秦庄",
        "lat": 34.5570,
        "lon": 135.7960,
        "thresholds": {"standby": 2.50, "caution": 3.00, "evacuation": 3.50, "danger": 4.00},
        "nara_log_id": 66,
    },
    {
        "river_id": "asukagawa",
        "river_name": "飛鳥川",
        "station_name": "今井",
        "lat": 34.5090,
        "lon": 135.7870,
        "thresholds": {"standby": 1.50, "caution": 1.90, "evacuation": 2.40, "danger": 2.70},
        "nara_log_id": 65,
    },
    {
        "river_id": "sogagawa",
        "river_name": "曽我川",
        "station_name": "曽我",
        "lat": 34.5130,
        "lon": 135.7580,
        "thresholds": {"standby": 2.10, "caution": 2.60, "evacuation": 3.20, "danger": 3.60},
        "nara_log_id": 62,
    },
    {
        "river_id": "yamatogawa",
        "river_name": "大和川",
        "station_name": "藤井",
        "lat": 34.5980,
        "lon": 135.7060,
        "thresholds": {"standby": 2.80, "caution": 3.50, "evacuation": 4.60, "danger": 5.20},
        "nara_log_id": 174,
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

HELI_TYPES = {
    "A109", "A119", "A139", "A169", "AW109", "AW119", "AW139", "AW169", "AW189",
    "AS32", "AS35", "AS50", "AS55", "AS65", "AS350", "AS355", "AS365", "EC20", "EC25",
    "EC30", "EC35", "EC45", "EC55", "EC75", "EC120", "EC130", "EC135", "EC145", "EC155", "EC225",
    "H125", "H130", "H135", "H145", "H155", "H160", "H175", "H215", "H225",
    "B06", "B06T", "B212", "B222", "B230", "B407", "B412", "B427", "B429", "B430", "B505",
    "BK17", "BK117", "MD52", "MD60", "MD90", "EXPL", "S76", "S92", "S70", "UH1", "UH60", "SH60", "CH47", "H47",
    "R22", "R44", "R66", "CABR", "B47G", "H500", "MI8", "NH90", "V22",
}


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
        return sec.get("last_success_at") or (sec.get("updated_at") if sec.get("status") in ("ok", "normal") else None)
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
# 1. 河川水位 (奈良県河川情報システム 公式テレメータ水位ログ)
# =====================================================================
def fetch_rivers(prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "rivers")
    nara_session = requests.Session()
    nara_session.mount("https://", LegacyTLSAdapter())
    nara_session.headers.update(HEADERS)

    stations_out: list[dict[str, Any]] = []
    ok_count = 0
    errors: list[str] = []

    for st in RIVER_STATIONS:
        log_url = f"https://www.kasen.pref.nara.jp/sppub/status/river_log_1_{st['nara_log_id']}.html"
        base = {
            "river_id": st["river_id"],
            "river_name": st["river_name"],
            "station_name": st["station_name"],
            "lat": st["lat"],
            "lon": st["lon"],
            "thresholds": st["thresholds"],
            "official_url": log_url,
        }
        try:
            res = nara_session.get(log_url, timeout=TIMEOUT)
            res.raise_for_status()
            res.encoding = res.apparent_encoding or "utf-8"
            soup = make_soup(res.text)

            # テーブルから「MM/DD HH:MM」と水位値(m)を抽出（ページは新しい順なので反転して時系列順へ）
            rows_parsed: list[dict[str, Any]] = []
            for tr in soup.find_all("tr"):
                cells = [c.get_text(" ", strip=True) for c in tr.find_all(["th", "td"])]
                if len(cells) != 2:
                    continue
                tm_m = re.search(r"(\d{2}:\d{2})", cells[0])
                val_m = re.search(r"(-?\d+(?:\.\d+)?)", cells[1])
                if tm_m and val_m:
                    rows_parsed.append({"time": tm_m.group(1), "value": round(float(val_m.group(1)), 2)})

            if not rows_parsed:
                raise RuntimeError("no valid water level rows")

            history = list(reversed(rows_parsed[:12]))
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
        "official_url": "https://www.kasen.pref.nara.jp/sppub/status/river_area.html",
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
# 4. 鉄道・道路運行情報 (近鉄・JR西日本・Yahoo!道路交通情報/JARTIC)
# =====================================================================
def classify_rail_text(line_name: str, full_text: str) -> tuple[str, str]:
    idx = full_text.find(line_name)
    if idx < 0:
        return "normal", "平常通り運転しています"
    window = full_text[idx : idx + 120]
    if any(k in window for k in ("運転見合わせ", "運休", "見合わせ")):
        return "suspended", "運転見合わせ・運休の情報があります"
    if any(k in window for k in ("遅れ", "遅延", "見込", "ダイヤ乱れ", "お知らせ")):
        return "delay", "遅れ・ダイヤ乱れの情報があります"
    return "normal", "平常通り運転しています"


def parse_yahoo_road(html: str) -> tuple[str, str]:
    """Yahoo!道路交通情報（JARTICデータ）の規制テーブルを解析"""
    soup = make_soup(html)
    # つぶやき・接続道路より前のメイン規制テーブルのみ抽出
    rows: list[tuple[str, str, str]] = []
    for tbl in soup.find_all("table"):
        headers = [th.get_text(strip=True) for th in tbl.find_all("th")]
        if "規制区間" not in headers and "規制内容" not in headers:
            continue
        for tr in tbl.find_all("tr"):
            tds = [td.get_text(" ", strip=True) for td in tr.find_all("td")]
            if len(tds) >= 3:
                sec = " ".join(tds[:-2])
                reg = tds[-2]
                cause = tds[-1]
                rows.append((sec, reg, cause))
            elif len(tds) == 2:
                rows.append((tds[0], tds[1], ""))

    if not rows:
        return "normal", "規制なし（順調）"

    # 通行止め判定
    for sec, reg, cause in rows:
        if "通行止" in reg or "通行止" in cause:
            return "suspended", f"通行止：{sec}（{cause or reg}）"[:48]

    # 渋滞・事故・車線規制・チェーン規制
    for sec, reg, cause in rows:
        if any(k in reg for k in ("渋滞", "車線規制", "チェーン規制", "入口閉鎖", "出口閉鎖")) or "事故" in cause:
            return "delay", f"{reg}：{sec}"[:48]

    # 路肩規制・その他工事規制のみの場合は順調＋注記
    active_minor = [(sec, reg) for sec, reg, _ in rows if reg and reg != "規制なし"]
    if active_minor:
        return "normal", f"順調（一部 {active_minor[0][1]}）"
    return "normal", "規制なし（順調）"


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

    # --- 道路 (2路線: Yahoo!道路交通情報 / JARTIC) ---
    road_specs = [
        ("road_keinawa", "京奈和道", "https://roadway.yahoo.co.jp/traffic/area/7/road/3150040/list"),
        ("road_nishimeihan", "西名阪道", "https://roadway.yahoo.co.jp/traffic/area/7/road/1053012/list"),
    ]
    for lid, name, rurl in road_specs:
        try:
            res = session.get(rurl, timeout=TIMEOUT)
            res.raise_for_status()
            res.encoding = res.apparent_encoding or "utf-8"
            st, summary = parse_yahoo_road(res.text)
            items.append({
                "id": lid, "name": name, "category": "road",
                "status": st, "summary": summary, "official_url": rurl,
            })
        except Exception as exc:
            errors.append(f"{name}: {exc}")
            items.append({
                "id": lid, "name": name, "category": "road",
                "status": "error", "summary": "取得エラー（公式で確認）", "official_url": rurl,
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
# 5. 最新ニュース (NHK現行RSS -> 48時間以上古い/失敗時は Yahoo!ニュースRSS)
# =====================================================================
def parse_rss_feeds(session: requests.Session, feed_urls: list[str], now_dt: datetime) -> list[tuple[int, float, dict[str, Any]]]:
    seen_titles: set[str] = set()
    parsed: list[tuple[int, float, dict[str, Any]]] = []
    cutoff_24h = now_dt - timedelta(hours=24)

    for feed_url in feed_urls:
        res = session.get(feed_url, timeout=TIMEOUT)
        res.raise_for_status()
        soup = make_soup(res.content.decode("utf-8", errors="replace"), xml=True)
        for item in soup.find_all("item")[:25]:
            title = (item.title.get_text(strip=True) if item.title else "").strip()
            link = (item.link.get_text(strip=True) if item.link else "https://www.nhk.or.jp/news/").strip()
            pub = item.pubDate.get_text(strip=True) if item.pubDate else ""
            if not title or title in seen_titles:
                continue
            seen_titles.add(title)
            dt: datetime | None = None
            if pub:
                try:
                    dt = email.utils.parsedate_to_datetime(pub).astimezone(JST)
                except Exception:
                    dt = None
            epoch = dt.timestamp() if dt else 0.0
            hm_str = dt.strftime("%H:%M") if dt else "--:--"
            pub_iso = iso_jst(dt) if dt else None
            # 24時間以内の記事のみ防災・気象・奈良関連の優先対象とする
            is_within_24h = dt is not None and dt >= cutoff_24h
            is_alert = is_within_24h and any(kw in title for kw in ALERT_NEWS_KEYWORDS)
            priority = 1 if is_alert else 0
            parsed.append((priority, epoch, {
                "time": hm_str,
                "published_at": pub_iso,
                "title": title,
                "url": link,
                "is_alert": is_alert,
            }))
    return parsed


def fetch_news(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    now_dt = now_jst()
    ts = iso_jst(now_dt)
    last_ok = prev_last_success(prev, "news")
    cutoff_48h = (now_dt - timedelta(hours=48)).timestamp()

    sources = [
        ("NHK", ["https://www.nhk.or.jp/rss/news/cat0.xml", "https://www.nhk.or.jp/rss/news/cat1.xml"]),
        ("Yahoo!ニュース", ["https://news.yahoo.co.jp/rss/topics/top-picks.xml", "https://news.yahoo.co.jp/rss/topics/domestic.xml"]),
    ]
    errors: list[str] = []

    for provider, urls in sources:
        try:
            parsed = parse_rss_feeds(session, urls, now_dt)
            if not parsed:
                raise RuntimeError("empty RSS")
            newest_epoch = max(x[1] for x in parsed)
            if newest_epoch < cutoff_48h:
                raise RuntimeError(f"stale feed (>48h old)")
            # 公開日時降順（24時間以内の防災・奈良関連のみ優先）
            parsed.sort(key=lambda x: (x[0], x[1]), reverse=True)
            top3 = [x[2] for x in parsed[:3]]
            return {
                "updated_at": ts,
                "last_success_at": ts,
                "status": "ok",
                "provider": provider,
                "items": top3,
            }
        except Exception as exc:
            errors.append(f"{provider}: {exc}")

    return {
        "updated_at": ts,
        "last_success_at": last_ok,
        "status": "error",
        "error_message": "; ".join(errors),
        "items": [],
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


# =====================================================================
# 7. 奈良上空 ADS-B スナップショット (api.adsb.lol -> opendata.adsb.fi -> OpenSky)
# =====================================================================
def is_heli_record(raw: dict[str, Any]) -> bool:
    cat = str(raw.get("category") or "").upper()
    if cat == "A7":
        return True
    t = str(raw.get("t") or "").upper().strip()
    if t and t in HELI_TYPES:
        return True
    call = str(raw.get("flight") or raw.get("r") or "").upper().strip()
    alt = raw.get("alt_baro")
    gs = raw.get("gs")
    if re.match(r"^(JA\d{2,4}[A-Z]{0,2}|DRHELI|FIRE|POL|KCG|JCG|NR\d)", call):
        if isinstance(alt, (int, float)) and 0 < alt <= 3500 and (not isinstance(gs, (int, float)) or gs <= 165):
            return True
    return False


def fetch_aircraft(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "aircraft")
    providers = [
        ("adsb.lol", f"https://api.adsb.lol/v2/lat/{REP_LAT}/lon/{REP_LON}/dist/25"),
        ("adsb.fi", f"https://opendata.adsb.fi/api/v2/lat/{REP_LAT}/lon/{REP_LON}/dist/25"),
        ("opensky", f"https://opensky-network.org/api/states/all?lamin={REP_LAT-0.38:.2f}&lomin={REP_LON-0.42:.2f}&lamax={REP_LAT+0.38:.2f}&lomax={REP_LON+0.42:.2f}"),
    ]
    errors: list[str] = []

    for name, url in providers:
        try:
            res = session.get(url, timeout=TIMEOUT)
            res.raise_for_status()
            data = res.json()
            if name == "opensky":
                raw_list = []
                for s in data.get("states") or []:
                    if s[6] is None or s[5] is None:
                        continue
                    raw_list.append({
                        "hex": s[0],
                        "flight": (s[1] or "").strip(),
                        "lon": s[5],
                        "lat": s[6],
                        "alt_baro": 0 if s[8] else (round(s[7] * 3.28084) if s[7] is not None else 0),
                        "gs": round(s[9] * 1.94384, 1) if s[9] is not None else None,
                        "track": s[10],
                        "category": "A7" if len(s) > 17 and s[17] == 8 else "",
                    })
            else:
                raw_list = data.get("ac") or data.get("aircraft") or []

            items: list[dict[str, Any]] = []
            for a in raw_list:
                lat = a.get("lat")
                lon = a.get("lon")
                hex_id = str(a.get("hex") or "").lower().strip()
                if not hex_id or not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
                    continue
                alt_raw = a.get("alt_baro")
                if alt_raw == "ground" or alt_raw is None:
                    alt = 0
                else:
                    try:
                        alt = max(0, int(round(float(alt_raw))))
                    except ValueError:
                        alt = 0
                callsign = str(a.get("flight") or a.get("r") or hex_id.upper()).strip() or hex_id.upper()
                track = a.get("track")
                items.append({
                    "hex": hex_id,
                    "callsign": callsign,
                    "type": str(a.get("t") or "").strip(),
                    "alt": alt,
                    "lat": round(float(lat), 5),
                    "lon": round(float(lon), 5),
                    "track": round(float(track), 1) if isinstance(track, (int, float)) else None,
                    "heli": is_heli_record(a),
                })

            return {
                "updated_at": ts,
                "last_success_at": ts,
                "status": "ok",
                "provider": name,
                "items": items[:30],
            }
        except Exception as exc:
            errors.append(f"{name}: {exc}")

    return {
        "updated_at": ts,
        "last_success_at": last_ok,
        "status": "error",
        "error_message": "; ".join(errors),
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
        "rivers": fetch_rivers(prev),
        "fire": fetch_fire(session, prev),
        "power": fetch_power(session, prev),
        "traffic": fetch_traffic(session, prev),
        "news": fetch_news(session, prev),
        "jma_warnings": fetch_jma_warnings(session, prev),
        "aircraft": fetch_aircraft(session, prev),
    }

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    summary = {k: result[k].get("status") for k in ("rivers", "fire", "power", "traffic", "news", "jma_warnings", "aircraft")}
    print(f"[fetch_all] generated_at={result['generated_at']} statuses={summary}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
