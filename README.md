# 防災・気象・奈良交通モニター

Androidタブレット横画面（16:9）常設用の **PWA 視覚表示専用** ダッシュボードです（音声・アラーム再生機能は含みません）。  
**GitHub Pages ＋ GitHub Actions** の完全サーバーレス構成（GAS不使用）で動作します。

## 主な機能
- **緊急地震速報・津波・最新地震3件**：P2P地震情報 API v2（WebSocket常時接続＋指数バックオフ再接続＋起動時REST履歴復元）、防災科研 強震モニタ（取得不可時は P2P `551` 日本地図へ自動フォールバック）
- **自宅周辺4河川マップ＆4分割ミニ折れ線グラフ**：寺川（田原本）・飛鳥川（大和高田）・曽我川（神楽）・大和川（王寺）の軽量 GeoJSON 流路ライン＋高DPI Canvas 折れ線グラフ＋地震震度マップ自動切替
- **奈良・田原本の天気＆雨雲レーダー**：Open-Meteo（`models=jma_seamless`）、気象庁 防災情報JSON（田原本町 `2936300`、GitHub Actions バックアップ二重化）、RainViewer 雨雲アニメーション
- **消防出動・停電・鉄道/道路・NHKニュース**：GitHub Actions（5分間隔）が `data` 孤立ブランチへ 1コミット強制上書きで `data.json` を配信
- **航空機モニター（ADS-B）**：自宅中心 10/20/30km 距離リング＋機体マーカー差分更新（自宅LAN `dump1090` JSON URL 指定対応）
- **プライバシー保護**：コード内は広域代表値（田原本町役場付近 `34.5542, 135.7928`）のみ。自宅座標・丸め設定（小数点2桁）・ピン非表示・カスタムURL・深夜自動リロード時刻はすべて端末の `localStorage` のみに保存

---

## GitHub 公開・初期セットアップ手順

### 1. リポジトリ作成とプッシュ
本プロジェクトを GitHub の公開リポジトリ（`main` ブランチ）へプッシュします。
> ※ ローカルテスト用に生成した `./data.json` は `main` ブランチへコミットせず、GitHub Actions の `data` ブランチ運用に任せるのがおすすめです。

### 2. GitHub Actions の書き込み権限を設定（必須）
1. リポジトリの **Settings** → **Actions** → **General** を開く
2. **Workflow permissions** で **Read and write permissions** を選択し **Save** をクリック

### 3. 初回 `fetch_data.yml` の手動実行
1. リポジトリの **Actions** タブを開く
2. 左メニューの **Fetch Public Hazard Data** を選択
3. **Run workflow** → **Run workflow** をクリックして初回実行
4. 完了後、`data` ブランチが作成され `data.json` が生成されたことを確認します（以降は5分間隔で自動更新され、`data` ブランチは常に最新1コミットのみ維持されます）
5. 60日無更新による自動停止は **Keepalive** ワークフロー（毎日 JST 04:15 に `.keepalive` を更新）が自動で防止します

### 4. GitHub Pages の公開
1. リポジトリの **Settings** → **Pages** を開く
2. **Source** に **Deploy from a branch** を選択
3. **Branch** に `main`、フォルダに `/ (root)` を指定して **Save**
4. 数分後に `https://<ユーザー名>.github.io/<リポジトリ名>/` で公開されます（`data.json` のURLは自動的に `https://raw.githubusercontent.com/<ユーザー名>/<リポジトリ名>/data/data.json` へ解決されます）

---

## Androidタブレット（Chrome）での PWA インストール手順
1. Androidタブレットを横向きにし、Chrome で公開URLを開く
2. 右上のメニュー（`⋮`）→ **「アプリをインストール」**（または **「ホーム画面に追加」**）をタップ
3. ホーム画面に追加されたアイコンから起動すると、アドレスバーなしの横画面全画面（`standalone`）で動作します
4. 画面右上の **`⚙ 自宅設定`** から必要に応じて以下を設定します（端末内 `localStorage` のみ保存）：
   - 自宅の緯度・経度（外部API送信時の座標丸め ON 推奨）
   - 自宅ピンラベル変更／非表示
   - 自宅LAN の `dump1090` JSON URL や `data.json` カスタムURL
   - 深夜自動リロード時刻（デフォルト `03:30`、警報発令中は自動スキップ）

---

## 動作確認用デモURL一覧
URL末尾に `?demo=...` を付けると実APIによる上書きを停止し、各種警戒モードの表示確認ができます。

| モード | パラメータ | 確認内容 |
| --- | --- | --- |
| 通常稼働（実データ） | パラメータなし | ブラウザ直結API＋`data.json` 実データ表示 |
| 大雨特別警報・氾濫危険 | `?demo=rain` | 大雨特別警報・寺川/飛鳥川の氾濫危険超過・停電・運休・通行止・外部電源断 |
| 緊急地震速報（警報） | `?demo=quake` | EEW警報・最大予測震度5強・地震震度マップ自動切替 |
| 津波警報 | `?demo=tsunami` | 近畿沿岸への津波警報発令モード |
| 取得エラー表示 | `?demo=error` | 河川欠測（グレー破線＆エラー表示）・最下部バー赤点滅確認 |

---

## ローカル開発・テスト
```bash
pip install -r requirements.txt
python scripts/fetch_all.py --out ./data.json
python -m http.server 8765 --bind 127.0.0.1
```
ブラウザで `http://127.0.0.1:8765/` を開いて確認できます。
