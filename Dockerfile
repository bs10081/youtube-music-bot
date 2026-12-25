# 多階段精簡構建（零冗餘 node_modules、零重複 Deno runtime、單一前端）
ARG APP_VERSION
ARG APP_GIT_SHA=dev
ARG YTDLP_VERSION=2026.08.19

# Stage 1: 構建前端
FROM node:24-slim AS frontend-builder
ARG APP_VERSION
ARG APP_GIT_SHA
ENV APP_VERSION=${APP_VERSION}
ENV APP_GIT_SHA=${APP_GIT_SHA}
WORKDIR /app
COPY package.json ./package.json
COPY frontend/package*.json ./frontend/
COPY src/utils/app-metadata.ts ./src/utils/app-metadata.ts
WORKDIR /app/frontend
RUN npm ci
WORKDIR /app
COPY frontend/ ./frontend/
ENV NODE_ENV=production
WORKDIR /app/frontend
RUN npm run build

# Stage 2: 構建後端（bun build 產出單一自包含 dist/index.js，無需複製 node_modules）
FROM oven/bun:1.3.14 AS backend-builder
ARG APP_VERSION
ARG APP_GIT_SHA
WORKDIR /app
ENV NODE_ENV=production
ENV APP_VERSION=${APP_VERSION}
ENV APP_GIT_SHA=${APP_GIT_SHA}
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile
COPY src/ ./src/
COPY scripts/check-playback.ts ./scripts/check-playback.ts
COPY tsconfig.json ./
RUN bun run build

# Stage 3: 極簡執行期映像（內建 Bun 同時兼任 yt-dlp EJS JS runtime，省去 125MB Deno + 60MB node_modules）
FROM oven/bun:1.3.14-slim
ARG APP_VERSION
ARG APP_GIT_SHA
ARG YTDLP_VERSION
WORKDIR /app

# hadolint ignore=DL3008
RUN apt-get update && apt-get install -y --no-install-recommends \
    mpv \
    ffmpeg \
    pulseaudio-utils \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*
RUN set -euxo pipefail; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64|amd64) ytdlp_asset="yt-dlp_linux" ;; \
      aarch64|arm64) ytdlp_asset="yt-dlp_linux_aarch64" ;; \
      armv7l|armhf) ytdlp_asset="yt-dlp_linux_armv7l" ;; \
      *) echo "Unsupported architecture for yt-dlp binary: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fSL --retry 3 "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${ytdlp_asset}" -o /usr/local/bin/yt-dlp; \
    curl -fSL --retry 3 "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/SHA2-256SUMS" -o /tmp/yt-dlp-SHA2-256SUMS; \
    expected_sha="$(awk -v asset="$ytdlp_asset" '$2 == asset || $2 == "*"asset {print $1}' /tmp/yt-dlp-SHA2-256SUMS)"; \
    test -n "$expected_sha"; \
    echo "${expected_sha}  /usr/local/bin/yt-dlp" | sha256sum -c -; \
    rm /tmp/yt-dlp-SHA2-256SUMS; \
    chmod +x /usr/local/bin/yt-dlp; \
    yt-dlp --version && mpv --version && ffmpeg -version | head -n 1 && bun --version

COPY --from=backend-builder /app/dist ./dist
COPY --from=frontend-builder /app/frontend/dist ./frontend/dist
COPY package.json ./

ENV NODE_ENV=production
ENV LOG_LEVEL=INFO
ENV APP_VERSION=${APP_VERSION}
ENV APP_GIT_SHA=${APP_GIT_SHA}
ENV SYNC_STATE_DB_PATH=/data/sync-state.sqlite
ENV APP_CACHE_DB_PATH=/data/app-cache.sqlite
ENV YTDLP_JS_RUNTIMES=bun
ENV WEB_STREAM_ENABLED=false
ENV AUDIO_OUTPUT_MODE_DEFAULT=host
ENV ROOM_AUTH_ENABLED=false
ENV TOKENBAR_ENABLED=false

LABEL org.opencontainers.image.version="${APP_VERSION}"
LABEL org.opencontainers.image.revision="${APP_GIT_SHA}"

EXPOSE 3000
# 選配 Folia bridge（FOLIA_BRIDGE=true 時啟用，主前端 /stage 已原生內建全螢幕舞台）
EXPOSE 9863

CMD ["bun", "run", "dist/index.js"]
