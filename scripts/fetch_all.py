#!/usr/bin/env python3
"""
防災・気象・奈良交通モニター — 定期データ取得スクリプト (GitHub Actions / ローカル両対応)

取得対象 (7カテゴリ):
  1. rivers       : 国土交通省「川の防災情報」テレメータ水位JSON (時刻遡りフォールバック＋前回値維持)
  2. fire         : 奈良県広域消防組合
  3. power        : 関西電力送配電 (奈良県内全域・複数地域対応)
  4. traffic      : 近鉄 (4路線) / JR西日本 (2路線) / Yahoo!道路交通情報・JARTIC (京奈和道・西名阪道)
  5. news         : NHKニュース公式RSS (www.nhk.or.jp) -> 遅延・停止時は Yahoo!ニュースRSS フォールバック
  6. jma_warnings : 気象庁 防災情報JSON (奈良県 290000 -> 田原本町 2936300)
  7. aircraft     : 奈良上空 ADS-B スナップショット (api.adsb.lol -> opendata.adsb.fi -> OpenSky)
"""

from __future__ import annotations

import argparse
import email.utils
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import requests
from bs4 import BeautifulSoup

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

# 対象4河川の公式テレメータ観測所マスタ（国土交通省「川の防災情報」実測局）
RIVER_STATIONS = [
    {
        "river_id": "teragawa",
        "river_name": "寺川",
        "station_name": "秦庄",
        "obs_fcd": "0742500400115",
        "lat": 34.5450,
        "lon": 135.7956,
        "thresholds": {"standby": 1.40, "caution": 2.80, "evacuation": 2.80, "danger": 3.30},
        "official_url": "https://www.river.go.jp/kawabou/ip/tm/obs/",
    },
    {
        "river_id": "asukagawa",
        "river_name": "飛鳥川",
        "station_name": "今井",
        "obs_fcd": "0742500400114",
        "lat": 34.5064,
        "lon": 135.7928,
        "thresholds": {"standby": 1.60, "caution": 2.70, "evacuation": 2.70, "danger": 2.80},
        "official_url": "https://www.river.go.jp/kawabou/ip/tm/obs/",
    },
    {
        "river_id": "sogagawa",
        "river_name": "曽我川",
        "station_name": "曽我",
        "obs_fcd": "0742500400111",
        "lat": 34.5111,
        "lon": 135.7739,
        "thresholds": {"standby": 1.30, "caution": 2.60, "evacuation": 2.90, "danger": 3.60},
        "official_url": "https://www.river.go.jp/kawabou/ip/tm/obs/",
    },
    {
        "river_id": "yamatogawa",
        "river_name": "大和川",
        "station_name": "藤井",
        "obs_fcd": "2206900400006",
        "lat": 34.5860,
        "lon": 135.6845,
        "thresholds": {"standby": 4.00, "caution": 5.00, "evacuation": 6.00, "danger": 6.50},
        "official_url": "https://www.river.go.jp/kawabou/ip/tm/obs/",
    },
]

NARA_MUNICIPALITIES = (
    "奈良市", "大和高田市", "大和郡山市", "天理市", "橿原市", "桜井市", "五條市", "御所市",
    "生駒市", "香芝市", "葛城市", "宇陀市", "山添村", "平群町", "三郷町", "斑鳩町",
    "安堵町", "川西町", "三宅町", "田原本町", "曽爾村", "御杖村", "高取町", "明日香村",
    "上牧町", "王寺町", "広陵町", "河合町", "吉野町", "大淀町", "下市町", "黒滝村",
    "天川村", "野迫川村", "十津川村", "下北山村", "上北山村", "川上村", "東吉野村",
)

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
    "警報", "台風", "線状降水帯", "停電", "運転見合わせ", "通行止", "奈良", "田原本",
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
# 1. 河川水位 (国交省 川の防災情報 JSON + 時刻遡り + 前回正常値引き継ぎ)
# =====================================================================
def get_river_base_time(session: requests.Session) -> datetime:
    try:
        r = session.get("https://www.river.go.jp/kawabou/file/system/tmCrntTime.json", timeout=TIMEOUT)
        if r.ok:
            crnt = r.json().get("crntObsTime", "")
            return datetime.strptime(crnt, "%Y/%m/%d %H:%M").replace(tzinfo=JST)
    except Exception:
        pass
    dt = now_jst()
    return dt.replace(minute=(dt.minute // 10) * 10, second=0, microsecond=0)


def parse_river_tmlist(data: dict[str, Any]) -> tuple[float, list[dict[str, Any]]]:
    min10 = [x for x in (data.get("min10Values") or []) if x.get("stg") is not None]
    hr = [x for x in (data.get("hrValues") or []) if x.get("stg") is not None]

    # 時系列（古い順）の12時間履歴を構築
    src = hr if hr else min10
    parsed: list[dict[str, Any]] = []
    for row in reversed(src[:12] if hr else src[:72:6]):
        m = re.search(r"(\d{2}:\d{2})", str(row.get("obsTime", "")))
        parsed.append({"time": m.group(1) if m else "--:--", "value": round(float(row["stg"]), 2)})

    if min10:
        latest_val = round(float(min10[0]["stg"]), 2)
        m = re.search(r"(\d{2}:\d{2})", str(min10[0].get("obsTime", "")))
        latest_tm = m.group(1) if m else "--:--"
        if not parsed or parsed[-1]["time"] != latest_tm:
            parsed.append({"time": latest_tm, "value": latest_val})
        else:
            parsed[-1]["value"] = latest_val
    elif parsed:
        latest_val = parsed[-1]["value"]
    else:
        raise RuntimeError("no valid stage observations")

    return latest_val, parsed[-13:]


def fetch_rivers(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    now_dt = now_jst()
    last_ok = prev_last_success(prev, "rivers")
    base_dt = get_river_base_time(session)

    prev_stations = {}
    prev_rivers = prev.get("rivers") if isinstance(prev.get("rivers"), dict) else {}
    prev_fresh = False
    if prev_rivers.get("updated_at"):
        try:
            prev_dt = datetime.fromisoformat(prev_rivers["updated_at"])
            prev_fresh = (now_dt - prev_dt) <= timedelta(minutes=60)
        except Exception:
            prev_fresh = False
    for ps in prev_rivers.get("stations") or []:
        if isinstance(ps, dict) and ps.get("river_id"):
            prev_stations[ps["river_id"]] = ps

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
        fetched = False
        last_exc: Exception | None = None

        # 最新時刻が未公開(404)の場合、0→10→20→30分前へ自動で遡る
        for delta_min in (0, 10, 20, 30):
            cand_dt = base_dt - timedelta(minutes=delta_min)
            dp = cand_dt.strftime("%Y%m%d/%H%M/")
            url = f"https://www.river.go.jp/kawabou/file/files/tmlist/stg/{dp}{st['obs_fcd']}.json"
            for attempt in range(2):
                try:
                    res = session.get(url, timeout=TIMEOUT)
                    if res.status_code == 404:
                        last_exc = RuntimeError("HTTP 404")
                        break  # 次の時刻候補へ
                    res.raise_for_status()
                    current_m, history = parse_river_tmlist(res.json())
                    stations_out.append({
                        **base,
                        "current_m": current_m,
                        "trend": calc_trend(history),
                        "level": river_level(st["thresholds"], current_m),
                        "history": history,
                    })
                    ok_count += 1
                    fetched = True
                    break
                except Exception as exc:
                    last_exc = exc
                    if attempt == 0:
                        time.sleep(0.4)
            if fetched:
                break

        if not fetched:
            # 60分以内の前回正常値があれば一時エラー耐性として引き継ぐ
            ps = prev_stations.get(st["river_id"])
            if prev_fresh and ps and ps.get("level") != "error" and ps.get("history"):
                stations_out.append(ps)
                ok_count += 1
                errors.append(f"{st['river_name']}({st['station_name']}): 前回値維持 ({last_exc})")
            else:
                errors.append(f"{st['river_name']}({st['station_name']}): {last_exc}")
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
        "official_url": "https://www.river.go.jp/kawabou/ip/tm/obs/",
        "stations": stations_out,
    }
    if errors:
        out["error_message"] = "; ".join(errors[:4])
    return out


# =====================================================================
# 2. 奈良県広域消防組合 (災害・出動情報・自宅近隣優先ソート＋履歴蓄積)
# =====================================================================
FIRE_HOME_MUNICIPALITY = "田原本町"
FIRE_NEARBY_MUNICIPALITIES = (
    "橿原市", "桜井市", "天理市", "川西町", "三宅町",
    "広陵町", "大和高田市", "大和郡山市", "明日香村", "高取町",
)


def fetch_fire(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    now_dt = now_jst()
    today_md = now_dt.strftime("%m/%d")
    now_hm = now_dt.strftime("%H:%M")
    last_ok = prev_last_success(prev, "fire")
    official_url = "https://www.naraksk119.jp/"
    alert_url = "https://www.naraksk119.jp/alert/index.html"
    prev_fire = prev.get("fire") if isinstance(prev, dict) else {}
    prev_hist: list[dict[str, Any]] = []
    prev_items_valid: list[dict[str, Any]] = []
    prev_fresh = False
    if isinstance(prev_fire, dict):
        if prev_fire.get("updated_at"):
            try:
                prev_dt = datetime.fromisoformat(str(prev_fire["updated_at"]))
                prev_fresh = (now_dt - prev_dt) <= timedelta(minutes=60)
            except Exception:
                prev_fresh = False
        if prev_fresh and prev_fire.get("status") == "ok":
            prev_items_valid = [x for x in (prev_fire.get("items") or []) if isinstance(x, dict) and x.get("type")]
        for x in (prev_fire.get("history") or []) + (prev_fire.get("items") or []):
            if isinstance(x, dict) and x.get("type"):
                prev_hist.append(x)

    def _extract_explicit_hm(raw_t: str) -> str | None:
        m = re.search(r"(\d{1,2})\s*[:時]\s*(\d{2})", raw_t or "")
        if not m:
            return None
        return f"{int(m.group(1)):02d}:{m.group(2)}"

    def _norm_kind(raw_txt: str) -> str:
        if "火災" in raw_txt:
            return "火災"
        if "救助" in raw_txt or "水難" in raw_txt:
            return "救助"
        if "救急" in raw_txt:
            return "救急"
        if "警戒" in raw_txt:
            return "警戒"
        return "その他"

    def _clean_location(raw_loc: str) -> str:
        # 読み仮名カッコ（ツチハシチョウ）や末尾助詞（付近で／付近の等）を正規化
        s = re.sub(r"[（(][ァ-ヶー・\s]+[）)]", "", raw_loc or "")
        s = re.sub(r"\s+", "", s)
        s = re.sub(r"付近[でのにへは、。]*$", "付近", s)
        s = re.sub(r"[でのにへは、。]+$", "", s)
        return (s or "奈良県広域管内")[:24]

    def _extract_location(raw_txt: str) -> str:
        cleaned = re.sub(r"[（(][ァ-ヶー・\s]+[）)]", "", raw_txt or "")
        for muni in NARA_MUNICIPALITIES:
            idx = cleaned.find(muni)
            if idx >= 0:
                seg = cleaned[idx:]
                m = re.match(r"([^\s、。　]{2,20})", seg)
                if m:
                    return _clean_location(m.group(1))
                return muni
        muni_m = re.search(r"([^\s、。　]{1,8}(?:市|町|村)[^\s、。　]{0,12})", cleaned)
        return _clean_location(muni_m.group(1)) if muni_m else "奈良県広域管内"

    def _proximity_rank(text: str) -> int:
        if "田原本" in text:
            return 0
        if any(m in text for m in FIRE_NEARBY_MUNICIPALITIES):
            return 1
        return 2

    def _dedup_key(item: dict[str, Any]) -> tuple[str, str, str, str]:
        kind = str(item.get("type") or "その他")
        dt_str = str(item.get("date") or today_md)
        norm_loc = _clean_location(str(item.get("location") or ""))
        norm_loc_base = re.sub(r"付近$", "", norm_loc)
        # 本文中に明示時刻がある場合のみ時刻をキーに含める（只今〜形式は同一事案の重複蓄積を防ぐ）
        exp_hm = _extract_explicit_hm(str(item.get("detail") or ""))
        return (kind, dt_str, exp_hm or "", norm_loc_base)

    def _decode_fire_html(resp: requests.Response) -> str:
        raw = resp.content
        for enc in ("cp932", "utf-8", "euc_jp"):
            try:
                txt = raw.decode(enc)
                if any(k in txt for k in ("災害", "火災", "救急", "救助", "警戒", "消防", "奈良", "管内")):
                    return txt
            except Exception:
                continue
        resp.encoding = resp.apparent_encoding or "cp932"
        return resp.text

    def _parse_alert_html(html: str) -> tuple[list[dict[str, Any]], int, str]:
        soup = make_soup(html)
        lis = [li.get_text(" ", strip=True) for li in soup.find_all("li") if li.get_text(strip=True)]
        raw_text = re.sub(r"\s+", " ", soup.get_text(" ", strip=True))
        items: list[dict[str, Any]] = []

        for li_txt in lis:
            if "災害は発生しておりません" in li_txt or "発生しておりません" in li_txt:
                continue
            kind = _norm_kind(li_txt)
            exp_hm = _extract_explicit_hm(li_txt)
            tm = exp_hm or now_hm
            loc = _extract_location(li_txt)
            prox = _proximity_rank(loc + " " + li_txt)
            st = "鎮火" if "鎮火" in li_txt else ("完了" if ("完了" in li_txt or "終了" in li_txt) else "出動中")
            detail = re.sub(r"\s+", " ", li_txt).strip()[:64]
            items.append({
                "type": kind,
                "date": today_md,
                "time": tm,
                "location": loc,
                "detail": detail,
                "status": st,
                "is_local": prox == 0,
                "is_nearby": prox <= 1,
                "recorded_at": ts,
            })

        # <li> 以外の形式（p / div / table 等）で掲載された場合のフォールバック
        if not items and "災害は発生しておりません" not in raw_text and "発生しておりません" not in raw_text:
            # パターン1: 種別＋時刻を含む文 / パターン2: 市町村名＋(火災|救助|救急|警戒)を含む文
            sentences = [s.strip() for s in re.split(r"[。\n\r]+", raw_text) if s.strip()]
            for sent in sentences:
                if not any(k in sent for k in ("火災", "救助", "救急", "警戒", "水難")):
                    continue
                if not any(k in sent for k in ("発生", "出動", "鎮火", "付近", "只今", "ただいま")):
                    continue
                kind = _norm_kind(sent)
                exp_hm = _extract_explicit_hm(sent)
                tm = exp_hm or now_hm
                loc = _extract_location(sent)
                prox = _proximity_rank(loc + " " + sent)
                st = "鎮火" if "鎮火" in sent else ("完了" if ("完了" in sent or "終了" in sent) else "出動中")
                items.append({
                    "type": kind,
                    "date": today_md,
                    "time": tm,
                    "location": loc,
                    "detail": sent[:64],
                    "status": st,
                    "is_local": prox == 0,
                    "is_nearby": prox <= 1,
                    "recorded_at": ts,
                })

        # 自宅（田原本町）→ 近隣市町村 → 管内その他 の優先順でソート（出動中を先頭）
        items.sort(
            key=lambda x: (
                0 if x["status"] == "出動中" else 1,
                _proximity_rank(str(x.get("location", "")) + " " + str(x.get("detail", ""))),
                str(x.get("time", "")),
            )
        )
        return items, len(lis), raw_text

    def _parse_item_dt(item: dict[str, Any]) -> datetime | None:
        rec = str(item.get("recorded_at") or "").strip()
        if rec:
            try:
                dt = datetime.fromisoformat(rec)
                return dt.astimezone(JST) if dt.tzinfo else dt.replace(tzinfo=JST)
            except Exception:
                pass
        dt_str = str(item.get("date") or "").strip()
        tm_str = str(item.get("time") or "").strip()
        m_d = re.match(r"^(\d{1,2})/(\d{1,2})$", dt_str)
        m_t = re.match(r"^(\d{1,2}):(\d{2})$", tm_str)
        if not (m_d and m_t):
            return None
        mo, dy = int(m_d.group(1)), int(m_d.group(2))
        hr, mn = int(m_t.group(1)), int(m_t.group(2))
        # 年跨ぎ考慮（現在日時から最も近い過去の年を補完）
        for yr in (now_dt.year, now_dt.year - 1):
            try:
                cand = datetime(yr, mo, dy, hr, mn, tzinfo=JST)
                if cand <= now_dt + timedelta(hours=1):
                    return cand
            except ValueError:
                continue
        return None

    def _is_within_24h(item: dict[str, Any]) -> bool:
        dt = _parse_item_dt(item)
        if dt is None:
            return False
        return (now_dt - dt) <= timedelta(hours=24)

    def _merge_history(current_items: list[dict[str, Any]], old_hist: list[dict[str, Any]]) -> list[dict[str, Any]]:
        merged: dict[tuple[str, str, str, str], dict[str, Any]] = {}
        cur_keys = {_dedup_key(x) for x in current_items}
        cutoff_dt = now_dt - timedelta(hours=24)

        # 古い履歴を古い順に読み込み、24時間超・パース不能を除外しつつ同一事案を統合
        sorted_old = sorted(
            [x for x in old_hist if _is_within_24h(x)],
            key=lambda r: (str(r.get("recorded_at", "")), str(r.get("date", "")), str(r.get("time", ""))),
        )
        for x in sorted_old:
            key = _dedup_key(x)
            loc = _clean_location(str(x.get("location") or ""))
            dt_str = str(x.get("date") or today_md)
            tm_str = str(x.get("time") or "--:--")
            old_status = str(x.get("status") or "完了")
            # 前回「出動中」だったが今回の公式一覧から消えた案件は「鎮火/完了」へ遷移して履歴保持
            if key not in cur_keys and old_status == "出動中":
                old_status = "鎮火" if x.get("type") == "火災" else "完了"

            existing = merged.get(key)
            first_time = existing["time"] if existing and existing.get("time") not in ("", "--:--") else tm_str
            first_rec = existing["recorded_at"] if existing and existing.get("recorded_at") else (x.get("recorded_at") or ts)
            prox = _proximity_rank(loc + " " + str(x.get("detail") or ""))
            merged[key] = {
                "type": x.get("type", "その他"),
                "date": dt_str,
                "time": first_time,
                "location": loc,
                "detail": str(x.get("detail") or "")[:64],
                "status": old_status,
                "is_local": prox == 0,
                "is_nearby": prox <= 1,
                "recorded_at": first_rec,
            }

        for x in current_items:
            key = _dedup_key(x)
            existing = merged.get(key)
            loc = _clean_location(str(x.get("location") or ""))
            dt_str = str(x.get("date") or today_md)
            exp_hm = _extract_explicit_hm(str(x.get("detail") or ""))
            # 初回検知時刻を維持し、状態・本文は最新へ更新
            tm_str = exp_hm or (existing["time"] if existing and existing.get("time") not in ("", "--:--") else str(x.get("time") or now_hm))
            rec_at = existing["recorded_at"] if existing and existing.get("recorded_at") else ts
            prox = _proximity_rank(loc + " " + str(x.get("detail") or ""))
            merged[key] = {
                "type": x.get("type", "その他"),
                "date": dt_str,
                "time": tm_str,
                "location": loc,
                "detail": str(x.get("detail") or "")[:64],
                "status": x.get("status", "出動中"),
                "is_local": prox == 0,
                "is_nearby": prox <= 1,
                "recorded_at": rec_at,
            }

        hist_list = [v for v in merged.values() if (_parse_item_dt(v) or cutoff_dt - timedelta(seconds=1)) >= cutoff_dt]
        hist_list.sort(
            key=lambda r: (str(r.get("recorded_at", "")), str(r.get("date", "")), str(r.get("time", ""))),
            reverse=True,
        )
        return hist_list[:20]

    http_status: int | None = None
    raw_snippet = ""
    try:
        res = session.get(alert_url, timeout=TIMEOUT)
        http_status = res.status_code
        res.raise_for_status()
        html = _decode_fire_html(res)
        items, li_cnt, raw_text = _parse_alert_html(html)
        raw_snippet = raw_text[:100]

        # もし alert/index.html が極端に短い・空だった場合はトップページの iframe を再確認
        if not raw_text.strip():
            top_res = session.get(official_url, timeout=TIMEOUT)
            top_res.raise_for_status()
            top_soup = make_soup(_decode_fire_html(top_res))
            iframe = top_soup.find("iframe", src=re.compile(r"alert", re.I))
            if iframe and iframe.get("src"):
                alt_url = requests.compat.urljoin(official_url, str(iframe["src"]))
                alt_res = session.get(alt_url, timeout=TIMEOUT)
                http_status = alt_res.status_code
                alt_res.raise_for_status()
                items, li_cnt, raw_text = _parse_alert_html(_decode_fire_html(alt_res))
                raw_snippet = raw_text[:100]

        active_count = sum(1 for x in items if x["status"] == "出動中")
        history = _merge_history(items, prev_hist)
        # current items にも履歴から初回検知時刻を反映して表示時刻ブレを防ぐ
        hist_by_key = {_dedup_key(h): h for h in history}
        for it in items:
            matched = hist_by_key.get(_dedup_key(it))
            if matched and matched.get("time"):
                it["time"] = matched["time"]

        print(
            f"[fire] http={http_status} li={li_cnt} parsed={len(items)} active={active_count} "
            f"history={len(history)} snippet={raw_snippet!r}"
        )
        return {
            "updated_at": ts,
            "last_success_at": ts,
            "status": "ok",
            "official_url": official_url,
            "active_count": active_count,
            "items": items[:8],
            "history": history,
        }
    except Exception as exc:
        print(
            f"[fire] ERROR http={http_status} err={exc} prev_items={len(prev_items_valid)} "
            f"prev_hist={len(prev_hist)} snippet={raw_snippet!r}"
        )
        # 取得失敗時は直前60分以内の有効案件・履歴を保持する
        fallback_items = prev_items_valid[:8]
        fallback_active = sum(1 for x in fallback_items if x.get("status") == "出動中")
        return {
            "updated_at": ts,
            "last_success_at": last_ok,
            "status": "error",
            "error_message": f"HTTP {http_status}: {exc}" if http_status else str(exc),
            "official_url": official_url,
            "active_count": fallback_active,
            "items": fallback_items,
            "history": _merge_history(fallback_items, prev_hist),
        }


# =====================================================================
# 3. 関西電力送配電 (奈良県内全域・複数地域対応)
# =====================================================================
def parse_nara_power_regions(soup: BeautifulSoup) -> list[dict[str, Any]]:
    regions: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    # テーブル行またはテキストから奈良県内市町村の停電情報を抽出
    for tr in soup.find_all("tr"):
        row_txt = tr.get_text(" ", strip=True)
        muni = next((m for m in NARA_MUNICIPALITIES if m in row_txt), None)
        if not muni:
            continue
        tds = [td.get_text(" ", strip=True) for td in tr.find_all(["th", "td"])]
        cnt_m = re.search(r"([0-9,]+)\s*軒", row_txt)
        cnt = int(cnt_m.group(1).replace(",", "")) if cnt_m else 0
        area_detail = ""
        status_text = "停電発生中"
        for cell in tds:
            if any(k in cell for k in ("復旧", "調査", "確認", "作業")):
                status_text = cell[:24]
            elif muni not in cell and "軒" not in cell and not area_detail and len(cell) <= 24:
                area_detail = cell
        key = (muni, area_detail)
        if key not in seen:
            seen.add(key)
            regions.append({
                "municipality": muni,
                "area_detail": area_detail or "一部地域",
                "count": cnt,
                "status_text": status_text,
            })

    if not regions:
        full_txt = soup.get_text(" ", strip=True)
        if "奈良県" in full_txt:
            for muni in NARA_MUNICIPALITIES:
                for mm in re.finditer(re.escape(muni) + r"[^。]{0,60}", full_txt):
                    seg = mm.group(0)
                    cnt_m = re.search(r"([0-9,]+)\s*軒", seg)
                    if cnt_m:
                        regions.append({
                            "municipality": muni,
                            "area_detail": "一部地域",
                            "count": int(cnt_m.group(1).replace(",", "")),
                            "status_text": "復旧作業中" if "復旧" in seg else "停電発生中",
                        })
                        break
    return regions


def fetch_power(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "power")
    official_url = "https://www.kansai-td.co.jp/teiden-info/index.php"
    base_api = "https://www.kansai-td.co.jp/interchange/teiden-info/ja"
    last_http: int | None = None
    last_snippet = ""
    try:
        lm_res = session.get(f"{base_api}/lastmodified-HP.json", timeout=TIMEOUT)
        last_http = lm_res.status_code
        last_snippet = lm_res.text[:120]
        if lm_res.status_code == 503 or "システムメンテナンス" in lm_res.text:
            print(f"[power] maintenance http={last_http} snippet={last_snippet!r}")
            return {
                "updated_at": ts,
                "last_success_at": last_ok,
                "status": "error",
                "area": "奈良県内",
                "total_outage_count": 0,
                "regions": [],
                "detail": "公式Web停止中（アプリで確認）",
                "error_message": "関西電力送配電Web停電情報が一時停止中（503メンテナンス）",
                "official_url": official_url,
            }
        lm_res.raise_for_status()
        lm_json = lm_res.json()
        official_dt = str(lm_json.get("datetime") or "")

        al_res = session.get(f"{base_api}/alert.json", timeout=TIMEOUT)
        last_http = al_res.status_code
        last_snippet = al_res.text[:120]
        al_res.raise_for_status()
        al_json = al_res.json()

        nara_alert = next(
            (c for c in (al_json.get("children") or []) if str(c.get("code")) == "29" or "奈良" in str(c.get("name", ""))),
            None,
        )

        regions: list[dict[str, Any]] = []
        total = 0
        pref_res = session.get(f"{base_api}/29.json", timeout=TIMEOUT)
        if pref_res.status_code == 200:
            pref_json = pref_res.json()
            total = int(pref_json.get("number") or 0)
            for child in pref_json.get("children") or []:
                muni_raw = str(child.get("name") or "")
                muni = re.sub(r"[\s\u3000]+", " ", muni_raw).strip()
                if not muni:
                    continue
                cnt = int(child.get("number") or 0)
                lessthan = int(child.get("lessthan") or 0)
                status_text = "10軒未満停電中" if lessthan == 1 and cnt == 0 else "停電発生中"
                regions.append({
                    "municipality": muni,
                    "area_detail": f"公式 {official_dt}" if official_dt else "一部地域",
                    "count": cnt,
                    "status_text": status_text,
                })
        elif pref_res.status_code != 404:
            last_http = pref_res.status_code
            last_snippet = pref_res.text[:120]
            pref_res.raise_for_status()

        if not regions and nara_alert:
            for child in nara_alert.get("children") or []:
                muni = re.sub(r"[\s\u3000]+", " ", str(child.get("name") or "")).strip()
                if muni:
                    regions.append({
                        "municipality": muni,
                        "area_detail": f"公式 {official_dt}" if official_dt else "一部地域",
                        "count": 0,
                        "status_text": "停電発生中",
                    })

        if regions:
            if total <= 0:
                total = sum(int(r.get("count") or 0) for r in regions)
            print(f"[power] dt={official_dt!r} regions={len(regions)} total={total}")
            return {
                "updated_at": ts,
                "last_success_at": ts,
                "status": "outage",
                "area": "奈良県内",
                "total_outage_count": total,
                "regions": regions,
                "detail": f"奈良県内 {len(regions)}地域 計{total:,}軒 停電中",
                "official_url": official_url,
            }

        print(f"[power] dt={official_dt!r} normal (no Nara outage)")
        return {
            "updated_at": ts,
            "last_success_at": ts,
            "status": "normal",
            "area": "奈良県内",
            "total_outage_count": 0,
            "regions": [],
            "detail": "停電なし",
            "official_url": official_url,
        }
    except Exception as exc:
        print(f"[power] ERROR http={last_http} err={exc} snippet={last_snippet!r}")
        return {
            "updated_at": ts,
            "last_success_at": last_ok,
            "status": "error",
            "area": "奈良県内",
            "total_outage_count": 0,
            "regions": [],
            "detail": "取得エラー（公式で確認）",
            "error_message": f"HTTP {last_http}: {exc}" if last_http else str(exc),
            "official_url": official_url,
        }


# =====================================================================
# 4. 鉄道・道路運行情報 (近鉄・JR西日本・Yahoo!道路交通情報/JARTIC)
# =====================================================================
def classify_rail_text(line_name: str, full_text: str) -> tuple[str, str, str]:
    """路線名周辺のテキストから (status, status_text, summary) を判定する"""
    # フッター・他社線運行情報などの定型文を除外
    body = full_text
    for stop_kw in ("近鉄列車運行情報について", "他社線運行情報", "鉄道運行情報について"):
        pos = body.find(stop_kw)
        if pos > 0:
            body = body[:pos]

    idx = body.find(line_name)
    if idx < 0:
        return "normal", "平常運転", "平常通り運転しています"
    window = body[idx : idx + 140]

    # 平常明記
    if "平常通り" in window or "平常どおり" in window:
        return "normal", "平常運転", "平常通り運転しています"

    # 一部運休（全線停止の「見合わせ」と明確に区別する）
    if "一部運休" in window or ("一部" in window and "運休" in window) or "一部列車が運休" in window:
        return "partial_suspend", "一部運休", "一部運休が発生しています"

    # 運転見合わせ（全線・主要区間停止）
    if "運転見合わせ" in window or "見合わせ" in window or "全線" in window and "運休" in window:
        return "suspend", "運転見合わせ", "運転見合わせの情報があります"

    # 単独「運休」の場合も一部運休表記がなければ運転見合わせ扱い
    if "運休" in window:
        return "suspend", "運転見合わせ", "運休・運転見合わせの情報があります"

    # 遅延
    if any(k in window for k in ("遅れ", "遅延", "見込", "ダイヤ乱れ", "お知らせ")):
        return "delay", "遅延", "遅れ・ダイヤ乱れの情報があります"

    return "normal", "平常運転", "平常通り運転しています"


def parse_yahoo_road(html: str) -> tuple[str, str]:
    soup = make_soup(html)
    rows: list[tuple[str, str, str]] = []
    for tbl in soup.find_all("table"):
        headers = [th.get_text(strip=True) for th in tbl.find_all("th")]
        if "規制区間" not in headers and "規制内容" not in headers:
            continue
        for tr in tbl.find_all("tr"):
            tds = [td.get_text(" ", strip=True) for td in tr.find_all("td")]
            if len(tds) >= 3:
                rows.append((" ".join(tds[:-2]), tds[-2], tds[-1]))
            elif len(tds) == 2:
                rows.append((tds[0], tds[1], ""))

    if not rows:
        return "normal", "規制なし（順調）"

    for sec, reg, cause in rows:
        if "通行止" in reg or "通行止" in cause:
            return "suspended", f"通行止：{sec}（{cause or reg}）"[:48]

    for sec, reg, cause in rows:
        if any(k in reg for k in ("渋滞", "車線規制", "チェーン規制", "入口閉鎖", "出口閉鎖")) or "事故" in cause:
            return "delay", f"{reg}：{sec}"[:48]

    active_minor = [(sec, reg) for sec, reg, _ in rows if reg and reg != "規制なし"]
    if active_minor:
        return "normal", f"順調（一部 {active_minor[0][1]}）"
    return "normal", "規制なし（順調）"


def fetch_traffic(session: requests.Session, prev: dict[str, Any]) -> dict[str, Any]:
    ts = iso_jst()
    last_ok = prev_last_success(prev, "traffic")
    items: list[dict[str, Any]] = []
    errors: list[str] = []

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
            st, st_text, summary = classify_rail_text(kw, ktext)
            items.append({
                "id": lid, "name": name, "category": "rail",
                "status": st, "status_text": st_text, "summary": summary, "official_url": kintetsu_url,
            })
    except Exception as exc:
        errors.append(f"近鉄: {exc}")
        for lid, name, _ in kintetsu_lines:
            items.append({
                "id": lid, "name": name, "category": "rail",
                "status": "error", "status_text": "取得エラー", "summary": "取得エラー（公式で確認）", "official_url": kintetsu_url,
            })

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
            st, st_text, summary = classify_rail_text(kw, jtext)
            items.append({
                "id": lid, "name": name, "category": "rail",
                "status": st, "status_text": st_text, "summary": summary, "official_url": jr_url,
            })
    except Exception as exc:
        errors.append(f"JR西日本: {exc}")
        for lid, name, _ in jr_lines:
            items.append({
                "id": lid, "name": name, "category": "rail",
                "status": "error", "status_text": "取得エラー", "summary": "取得エラー（公式で確認）", "official_url": jr_url,
            })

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
# 5. 最新ニュース (公開日時の降順・速報優先は2時間以内のみ)
# =====================================================================
def parse_rss_feeds(session: requests.Session, feed_urls: list[str], now_dt: datetime) -> list[tuple[int, float, dict[str, Any]]]:
    seen_titles: set[str] = set()
    parsed: list[tuple[int, float, dict[str, Any]]] = []
    cutoff_2h = now_dt - timedelta(hours=2)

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
            if dt:
                time_str = dt.strftime("%H:%M") if dt.date() == now_dt.date() else dt.strftime("%m/%d %H:%M")
            else:
                time_str = "--:--"
            pub_iso = iso_jst(dt) if dt else None
            is_within_2h = dt is not None and dt >= cutoff_2h
            is_alert = is_within_2h and any(kw in title for kw in ALERT_NEWS_KEYWORDS)
            priority = 1 if is_alert else 0
            parsed.append((priority, epoch, {
                "time": time_str,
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
                raise RuntimeError("stale feed (>48h old)")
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
    url = "https://www.jma.go.jp/bosai/warning/data/r8/290000.json"
    try:
        res = session.get(url, timeout=TIMEOUT)
        res.raise_for_status()
        raw = res.json()
        bulletins = raw if isinstance(raw, list) else [raw]
        bulletins_sorted = sorted(
            [b for b in bulletins if isinstance(b, dict)],
            key=lambda b: str(b.get("reportDatetime") or ""),
            reverse=True,
        )
        latest_report_dt = next(
            (str(b.get("reportDatetime")) for b in bulletins_sorted if b.get("reportDatetime")),
            None,
        )

        items: list[dict[str, Any]] = []
        seen: set[str] = set()
        for b in bulletins_sorted:
            warn_block = b.get("warning") or {}
            for area in warn_block.get("class20Items") or []:
                if str(area.get("areaCode")) != "2936300":
                    continue
                for w in area.get("kinds") or []:
                    st = w.get("status")
                    if st not in ("発表", "継続"):
                        continue
                    code = str(w.get("code", "")).zfill(2)
                    if code in seen:
                        continue
                    seen.add(code)
                    if code in JMA_WARN_CODES:
                        name, level = JMA_WARN_CODES[code]
                    else:
                        print(f"[jma_warnings] unknown code={code!r} status={st!r}")
                        name, level = (f"その他警報・注意報({code})", "advisory")
                    items.append({"code": code, "name": name, "level": level, "status": st})
            # 旧フォーマット互換フォールバック
            for at in b.get("areaTypes") or []:
                for area in at.get("areas") or []:
                    if str(area.get("code")) != "2936300":
                        continue
                    for w in area.get("warnings") or []:
                        st = w.get("status")
                        if st not in ("発表", "継続"):
                            continue
                        code = str(w.get("code", "")).zfill(2)
                        if code in seen:
                            continue
                        seen.add(code)
                        if code in JMA_WARN_CODES:
                            name, level = JMA_WARN_CODES[code]
                        else:
                            print(f"[jma_warnings] unknown code={code!r} status={st!r}")
                            name, level = (f"その他警報・注意報({code})", "advisory")
                        items.append({"code": code, "name": name, "level": level, "status": st})

        order = {"special": 0, "warning": 1, "advisory": 2}
        items.sort(key=lambda x: order.get(x["level"], 9))
        print(
            f"[jma_warnings] bulletins={len(bulletins_sorted)} reportDatetime={latest_report_dt} "
            f"area=2936300 items={len(items)}"
        )
        return {
            "updated_at": ts,
            "last_success_at": ts,
            "report_datetime": latest_report_dt,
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
# 7. 奈良上空 ADS-B スナップショット (便名文字化け正規化付き)
# =====================================================================
def clean_ident(val: Any) -> str:
    s = str(val or "").strip()
    if not s:
        return ""
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in s):
        return ""
    if "@@@" in s or re.fullmatch(r"[\s@?_*.\-]+", s):
        return ""
    # 英数字が1文字も含まれない記号列は無効
    if not re.search(r"[A-Za-z0-9]", s):
        return ""
    return s


def normalize_callsign(flight: Any, reg: Any, ac_type: Any, hex_id: str) -> str:
    f = clean_ident(flight)
    if f:
        return f
    r = clean_ident(reg)
    if r:
        return r
    t = clean_ident(ac_type)
    if t:
        return f"{t} (便名不明)"
    return hex_id.upper()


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
                ac_type = clean_ident(a.get("t"))
                callsign = normalize_callsign(a.get("flight"), a.get("r"), ac_type, hex_id)
                track = a.get("track")
                items.append({
                    "hex": hex_id,
                    "callsign": callsign,
                    "type": ac_type,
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
        return json.loads(p.read_text(encoding="utf-8-sig"))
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
