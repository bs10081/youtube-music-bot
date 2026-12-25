<p align="center">
  <img src="frontend/public/og-banner.jpg" alt="SONA · Spatial Sound Room" width="100%" />
</p>

# SONA · Spatial Sound Room

> 一座專為共享空間與私人書房打造的黑膠聆聽室 WebUI —— 基於 YouTube Music、Bun、Hono 與 mpv，結合 **Swiss Acoustic Monolith** 設計系統、**主機與瀏覽器毫秒級同步收聽**、**限定彩膠唱盤**、**原生 AI Agent 接入（Remote MCP / Tokenbar / CLI）** 與 **樹莓派 3B 等級低資源極致最佳化**。

![Version](https://img.shields.io/badge/version-0.22.0-ff4d1a?style=flat-square)
![Runtime](https://img.shields.io/badge/runtime-Bun-f5f3ee?style=flat-square)
![Frontend](https://img.shields.io/badge/frontend-React%2019%20%2B%20Vite-141418?style=flat-square)
![Registry](https://img.shields.io/badge/image-GHCR%20amd64%20%2F%20arm64-0e0e11?style=flat-square)

---

## 核心特色

### 1. SONA 設計系統與全套 PWA 體驗
- **雙腔體黑膠主控台（Split-Chamber Monolith）**：從零重構的視覺語言（靈感源自 Braun Atelier、Dieter Rams 與東京黑膠聆聽室），提供 **Carbon Atelier（夜幕碳黑）** 與 **Alabaster（溫潤石膏）** 雙主題與動態 OKLCH 專輯色域光暈。
- **限定彩膠 × 智慧封面適配**：依每張專輯色調動態壓製半透明煙燻彩膠（亦支援切換經典 180g 黑膠）；自動偵測 YouTube 影片縮圖比例，1:1 專輯封面以純淨唱片封套呈現，16:9 MV 則自動套用專屬 `VIDEO EDITION` 裱框。
- **內建影院舞台（`/stage`）**：無需額外啟動 `folia-web` 容器，內建全螢幕舞台模式，完整自適應 MacBook 16:10、桌機 16:9、4K（3840×2160）與手機直／橫向雙欄版面。
- **完整 PWA 與分享預覽**：內建 `manifest.webmanifest`、iOS 主畫面圖示（`apple-touch-icon`）、Android Maskable Icon、高對比光學向量 `favicon.svg` 與 `1200×630` OpenGraph 分享縮圖。

### 2. 主機與瀏覽器同步收聽（Spotify Jam / SharePlay 架構）
- **三段輸出模式**：可在設定中即時切換 **實體音響（`host`）**、**僅網頁（`web`）**、**同步廣播（`both`）**，並支援透過環境變數 `WEB_STREAM_ENABLED` 決定是否開放此功能。
- **零轉碼、零 CPU 額外負擔**：主機 `mpv` 全程走原生 ALSA / PulseAudio / CoreAudio（0% 轉碼 CPU、約 20ms 音量／暫停／拖曳響應）；瀏覽器透過 `/api/audio/track/:videoId` 零拷貝 HTTP `206 Partial Content` 直連串流原生 M4A 音軌。
- **NTP 鎖相與 Safari 專屬優化**：透過 `/api/audio/clock` 預校準伺服器時鐘；Chrome / Firefox 採用 3 區段無變調彈性鎖相（`0.95×–1.05×`），iOS / macOS Safari 鎖定 `playbackRate = 1.0` 搭配播放後緩衝內微調鎖相，徹底消除斷音與亞秒級回音。
- **網頁端雙音軌等功率 Crossfade**：桌面與 Android 瀏覽器內建 `active` / `standby` / `outgoing` 雙音軌預載與 `cos / sin` 等功率曲線淡入淡出，與主機 `mpv` 完美同步；iOS 完整支援鎖屏／動態島 `MediaSession` 曲目與進度控制。

### 3. 100× 效能最佳化、聲學平衡與無限電台 2.0
- **0-AF 原生音量平衡（-14 LUFS）**：以零濾鏡原生混音增益搭配 SQLite 永久 LUFS 快取，完全淘汰高耗能的雙重即時 `loudnorm` / `dynaudnorm` 濾鏡（樹莓派 3B 省下超過 40× 音訊 CPU）。
- **無限電台 2.0（過夜不中斷）**：200 首防重複記憶、歌手多樣性約束、6 小時壞軌自動黑名單、斷網指數退避自動恢復，以及 SQLite 持久化電台狀態（重啟後仍記得品味種子，但不自動出聲）。
- **即時 BPM 與多來源同步歌詞**：本地背景 DSP 偵測每首歌曲 BPM 並永久快取；同步歌詞採多來源降級引擎（YouTube Music → LRCLIB → 網易雲音樂 LRC → 純文字詞頁）。
- **全域歌手與專輯檢視**：搜尋、探索、熱播榜、待播清單與唱盤上的任一歌手與專輯皆可點擊檢視完整介紹與曲目。
- **冷啟動首播防呆**：驗證磁碟快取 URL 可達性、失效立即重抽、延後冷啟動預載，杜絕剛部署好第一次點歌失敗。

### 4. 房間分享權限與 AI Agent 原生接入
- **分級權限與口令入場**：支援 `ROOM_AUTH_ENABLED=true` 搭配團隊共享口令 `ROOM_PASSCODE`（共聽成員 DJ 權限）、一鍵複製與隨時撤銷重置的分享連結（DJ / 靜聽訪客）及 `ROOM_ADMIN_KEY`（房主完整管理）。
- **Remote MCP（Streamable HTTP）**：內建 `POST /mcp`（JSON-RPC 2.0），支援 `initialize`、`tools/list`、`tools/call`，可直接接入 Claude / OpenBot / Muse AI 等支援 MCP 的 Agent。
- **Tokenbar A2A Bridge**：支援透過 `tokenbar.me` 與其他 AI Agent 互聯，透過一次性入房口令自動配對信任，支援自然語言指令與 `/play`、`/queue`、`/now`、`/skip` 等斜線命令。
- **CLI 與 `/llms.txt`**：內建 `scripts/sona-cli.ts` 命令列工具與機器可讀的 `GET /llms.txt` AI 接入指南。

---

## 系統架構

```
┌──────────────────────────────┐        WebSocket (/ws) + NTP Clock        ┌──────────────────────────────────┐
│  iPhone / Mac / Desktop 瀏覽器 │ ◄───────────────────────────────────────► │      SONA Backend (Bun + Hono)   │
│  React 19 · Zustand · PWA    │                                           │  - Queue / Radio 2.0 / Preload   │
│  - Dual-Deck 206 M4A Sync    │ ◄──── HTTP 206 Range Zero-Copy M4A ────── │  - Unified SQLite (sync + cache) │
│  - Equal-Power Crossfade     │                                           │  - yt-dlp (Opus + M4A single run)│
│  - Native iOS MediaSession   │                                           │  - Multi-source Lyrics + DSP BPM │
└──────────────────────────────┘                                           │  - Remote MCP + Tokenbar Bridge  │
                                                                           └────────────────┬─────────────────┘
┌──────────────────────────────┐     POST /mcp  |  Tokenbar A2A                             │ Native mpv IPC
│  AI Agents (Muse / OpenBot)  │ ──────────────────────────────────────────►                │ (0-AF LUFS + Warm Deck)
└──────────────────────────────┘                                                            ▼
                                                                           ┌──────────────────────────────────┐
                                                                           │     主機實體音響 (ALSA/CoreAudio) │
                                                                           └──────────────────────────────────┘
```

---

## 快速部署（Docker Compose + GHCR）

官方映像統一發布於 **GitHub Container Registry**（支援 `linux/amd64` 與 `linux/arm64` 原生建置，免登入即可拉取）：

```
ghcr.io/bs10081/youtube-music-bot:latest
```

### 1. 使用 `docker-compose.yml`（推薦，含樹莓派 3B / 4 / 5）

```yaml
services:
  youtube-music-bot:
    image: ghcr.io/bs10081/youtube-music-bot:latest
    container_name: youtube-music-bot
    restart: unless-stopped
    pull_policy: always
    ports:
      - "3000:3000" # WebUI + 內建 /stage + /mcp + /llms.txt
    devices:
      - /dev/snd:/dev/snd
    group_add:
      - audio
    environment:
      - NODE_ENV=production
      - LOG_LEVEL=INFO
      - SYNC_STATE_DB_PATH=/data/sync-state.sqlite
      - APP_CACHE_DB_PATH=/data/app-cache.sqlite
      - YTDLP_EXTRACTOR_ARGS=youtube:player_client=default
      - YTDLP_JS_RUNTIMES=bun
      # 網頁同步收聽（選配）
      - WEB_STREAM_ENABLED=true
      - AUDIO_OUTPUT_MODE_DEFAULT=both # host | web | both
      # 公網 / 實驗室分享認證（選配）
      - ROOM_AUTH_ENABLED=true
      - ROOM_PASSCODE=your-lab-passcode
      - ROOM_ADMIN_KEY=your-secret-admin-key
    volumes:
      - sync-state:/data
    labels:
      - com.centurylinklabs.watchtower.enable=true

  watchtower:
    image: nickfedor/watchtower:latest
    container_name: watchtower
    restart: unless-stopped
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    command: --interval 300 --cleanup --label-enable

volumes:
  sync-state:
```

啟動與更新：

```bash
docker compose up -d
# 手動立即更新（因 Dockerfile 層級最佳化，增量拉取通常僅 ~500-800 KB）
docker compose pull youtube-music-bot && docker compose up -d youtube-music-bot
```

### 2. macOS 音訊直通（Docker Desktop）

若在 macOS 使用 Docker Desktop，可透過 PulseAudio TCP 轉送音訊回本機：

```bash
brew install pulseaudio
pulseaudio --daemon --exit-idle-time=-1 \
  --load="module-native-protocol-tcp auth-ip-acl=127.0.0.1;172.16.0.0/12;192.168.65.0/24"
docker compose -f docker-compose.yml -f docker-compose.macos.yml up -d
```

---

## 本機開發與驗證

### 環境需求
- [Bun](https://bun.sh/)（同時作為後端 Runtime 與 `yt-dlp` JS Challenge Runtime，已免安裝 Deno）
- `mpv` 與 `yt-dlp`（macOS：`brew install mpv yt-dlp`；Linux：`apt install mpv` + 最新版 `yt-dlp`）
- Node.js 22+（前端建置與 Vitest 測試）

### 啟動開發伺服器

```bash
# 安裝依賴
bun install && (cd frontend && npm install)

# 終端 1：後端（http://127.0.0.1:3000）
bun run dev

# 終端 2：前端（http://127.0.0.1:5174，自動代理 API 與 WebSocket）
npm run dev:frontend
```

### 測試與建置

```bash
bun run typecheck
bun test src/__tests__
bun run build
(cd frontend && npm test && npm run build)
```

---

## AI Agent 接入方式

| 方式 | 入口 / 指令 | 適用對象 |
|---|---|---|
| **Remote MCP** | `POST http://<host>:3000/mcp`（支援 `Bearer` 或 `?key=`） | Claude、Cursor、OpenBot、Muse AI 等 MCP 客戶端 |
| **Tokenbar A2A** | 設定 `TOKENBAR_ENABLED=true`，於設定頁複製地址與入房口令 | 透過 `tokenbar.me` 跨代理互聯的 AI Agent |
| **CLI 工具** | `SONA_URL=http://<host>:3000 bun run cli -- play "歌名"` | 終端機自動化、Shell 腳本與本機 Agent |
| **AI 說明檔** | `GET http://<host>:3000/llms.txt` | 讓任何 LLM / Agent 自動讀懂所有點歌工具與端點 |

---

## 環境變數總覽

| 類別 | 變數 | 說明 |
|---|---|---|
| **基礎服務** | `PORT` / `HOST` / `LOG_LEVEL` | 服務埠號（預設 `3000`）、綁定位址、日誌等級 |
| **資料持久化** | `SYNC_STATE_DB_PATH` / `APP_CACHE_DB_PATH` / `DISCOVER_STATS_DB_PATH` | SQLite 資料庫路徑（曲庫同步、LUFS/BPM/歌詞/電台狀態、熱播統計） |
| **網頁同步串流** | `WEB_STREAM_ENABLED` / `AUDIO_OUTPUT_MODE_DEFAULT` / `WEB_DECOUPLED_DEFAULT` | 是否開啟網頁收聽開關（`true`/`false`）、預設模式（`host`/`web`/`both`）、預設獨立電台模式（預設 `true`） |
| **房間權限分享** | `ROOM_AUTH_ENABLED` / `ROOM_PASSCODE` / `ROOM_ADMIN_KEY` | 啟用入場驗證、共享口令（DJ 權限）、房主管理金鑰 |
| **AI 接入** | `AGENT_API_TOKEN` / `AGENT_JOIN_CODE` | MCP / Agent API 金鑰與 Tokenbar 配對口令 |
| **Tokenbar A2A** | `TOKENBAR_ENABLED` / `TOKENBAR_BASE_URL` / `TOKENBAR_NAME` / `TOKENBAR_REQUIRE_JOIN_CODE` | 啟用 Tokenbar 橋接與自動配對設定 |
| **YouTube 抽流** | `YTDLP_EXTRACTOR_ARGS` / `YTDLP_JS_RUNTIMES` / `YTDLP_COOKIES_FILE` / `YTDLP_TIMEOUT_MS` | 預設 `youtube:player_client=default` 與 `bun`；遇風控可掛載唯讀 cookies |
| **選配橋接** | `FOLIA_BRIDGE` / `FOLIA_PORT` / `FOLIA_HOST` | 選配啟用外部 Folia 桌面版 WebSocket 橋接（預設 `false`） |

---

## 疑難排解與播放檢測

### 1. 執行實際串流煙霧測試

```bash
# 本機原始碼環境
bun run check:playback dQw4w9WgXcQ D2HoBIh3zJ4

# 容器內（使用與正式環境相同出口 IP）
docker compose exec -T youtube-music-bot \
  bun run dist/check-playback.js dQw4w9WgXcQ D2HoBIh3zJ4
```

### 2. YouTube 要求登入或風控驗證
將匯出的 `youtube-cookies.txt` 以唯讀方式掛載到容器（勿打包進 Image）：

```yaml
volumes:
  - ./secrets:/app/secrets:ro
environment:
  - YTDLP_COOKIES_FILE=/app/secrets/youtube-cookies.txt
```

### 3. 檢查服務狀態與環境資訊
- `GET /api/health`：檢查服務存活、目前版本與 Git SHA。
- `GET /api/system/info`：檢視有效 `yt-dlp` 參數、本機依賴與輸出模式狀態。

---

## CI / CD 與發佈流程

- 推送至 `main` 後，[.github/workflows/docker-image.yml](.github/workflows/docker-image.yml) 會先執行後端型別檢查／測試、前端測試與建置、Dockerfile Lint，全部通過後平行啟動 **原生 `amd64` 與 `arm64`（`ubuntu-24.04-arm`，無 QEMU）** 建置並合併推至 `ghcr.io/bs10081/youtube-music-bot`。
- 根目錄 [package.json](package.json) 為單一版本事實來源（Single Source of Truth），自動標籤包含 `latest`、`main`、`sha-<commit>` 與 `<version>`；搭配 Watchtower 可於樹莓派自動拉取更新。

---

## 專案結構

```text
youtube-music-bot/
├── package.json                  # 版本與後端腳本（Single Source of Truth）
├── Dockerfile                    # 多階段精簡建置（Bun + mpv + yt-dlp，層級快取最佳化）
├── docker-compose.yml            # GHCR + Watchtower 正式部署範本
├── scripts/
│   ├── sona-cli.ts               # SONA 命令列點歌與控制工具
│   └── check-playback.ts         # 串流與 mpv 解碼驗證腳本
├── src/                          # Bun + Hono 後端
│   ├── server.ts                 # HTTP / WebSocket / /mcp / /llms.txt / SPA 靜態服務
│   ├── routes/
│   │   ├── api.ts                # REST API、NTP Clock 與 HTTP 206 音訊直連代理
│   │   └── mcp.ts                # Remote MCP (Streamable HTTP JSON-RPC 2.0)
│   ├── services/                 # queue / player / music / bpm / lyrics / room-auth / tokenbar / agent-tools
│   ├── websocket/                # 即時狀態同步、曲庫同步與選配 Folia Bridge
│   └── __tests__/                # 後端單元與整合測試（300+ 測試案例）
└── frontend/                     # React 19 + Vite + Tailwind CSS v4 前端
    ├── public/                   # PWA manifest、彩膠 App Icon、光學向量 Favicon、OG Banner
    ├── src/sona/                 # SONA 雙腔體介面、彩膠唱盤、影院舞台、設定與鎖定頁
    ├── src/hooks/                # WebSocket、雙音軌同步收聽（useWebAudioListener）與歌詞同步
    └── tests/                    # Vitest + Testing Library 前端測試
```

## 授權

MIT License — 最初基於 [youtube-music-cli](https://github.com/involvex/youtube-music-cli) 衍生並全面重構演進。
