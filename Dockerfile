FROM node:22-bookworm-slim

# Install ffmpeg, chromium (for headless Puppeteer fallback), fonts for burned-in ASS captions,
# python3 + venv/pip, git, unzip, curl, nightly yt-dlp[default,curl-cffi], bgutil-ytdlp-pot-provider,
# Deno (recommended JS runtime for yt-dlp-ejs), and the Node.js bgutil PO Token server.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      ffmpeg \
      chromium \
      python3 \
      python3-pip \
      python3-venv \
      git \
      unzip \
      ca-certificates \
      curl \
      fonts-dejavu-core \
      fonts-liberation && \
    python3 -m venv /opt/ytdlp-venv && \
    /opt/ytdlp-venv/bin/pip install --no-cache-dir --upgrade --pre "yt-dlp[default,curl-cffi]" bgutil-ytdlp-pot-provider && \
    ln -sf /opt/ytdlp-venv/bin/yt-dlp /usr/local/bin/yt-dlp && \
    (curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh || true) && \
    (git clone --depth 1 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil-pot && \
      cd /opt/bgutil-pot/server && npm ci && npx tsc || true) && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

ENV PATH="/usr/local/bin:${PATH}"
ENV BGUTIL_POT_SERVER_HOME="/opt/bgutil-pot/server"
ENV PUPPETEER_EXECUTABLE_PATH="/usr/bin/chromium"
ENV PUPPETEER_SKIP_DOWNLOAD="true"

WORKDIR /app

# Install root full-stack dependencies
COPY package.json ./
RUN npm install --legacy-peer-deps

# Copy full-stack app source and build React + Vite production bundle
COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["npx", "tsx", "server.ts"]
