FROM node:22-bookworm-slim AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

COPY package*.json ./
COPY scripts/patch-next.mjs ./scripts/
RUN npm ci

FROM deps AS builder
WORKDIR /app

COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS whisper
WORKDIR /tmp/whisper.cpp
ARG WHISPER_CPP_VERSION=v1.7.6
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    cmake \
    git \
  && git clone --depth 1 --branch "${WHISPER_CPP_VERSION}" https://github.com/ggerganov/whisper.cpp.git /tmp/whisper.cpp \
  && cmake -S /tmp/whisper.cpp -B /tmp/whisper.cpp/build -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_EXAMPLES=ON -DGGML_NATIVE=OFF -DGGML_CPU_ARM_ARCH=armv8-a \
  && cmake --build /tmp/whisper.cpp/build --config Release -j"$(nproc)" \
  && cp /tmp/whisper.cpp/build/bin/whisper-cli /usr/local/bin/whisper-cli \
  && find /tmp/whisper.cpp/build -name '*.so*' -exec cp -P {} /usr/local/lib/ \; \
  && rm -rf /var/lib/apt/lists/* /tmp/whisper.cpp

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PYTHON_VENV=/opt/eggent-python
ENV PATH="${PYTHON_VENV}/bin:${PATH}"
ENV LD_LIBRARY_PATH=/usr/local/lib
ENV PIP_DISABLE_PIP_VERSION_CHECK=1
ENV PIP_NO_CACHE_DIR=1
ENV TMPDIR=/app/data/tmp
ENV PLAYWRIGHT_BROWSERS_PATH=/app/data/ms-playwright
ENV npm_config_cache=/app/data/npm-cache
ENV XDG_CACHE_HOME=/app/data/.cache

RUN mkdir -p "${TMPDIR}" "${PLAYWRIGHT_BROWSERS_PATH}" "${npm_config_cache}" "${XDG_CACHE_HOME}"

# ripgrep here and fd below are what the agent's grep and find tools run. Without
# them on the system the runtime downloads them from GitHub at first use, and
# that download fails behind a shared address (GitHub's anonymous API quota).
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    binutils \
    ca-certificates \
    curl \
    dnsutils \
    ffmpeg \
    file \
    git \
    jq \
    make \
    libgomp1 \
    libasound2 \
    libatk1.0-0 \
    libatspi2.0-0 \
    libdbus-1-3 \
    libgbm1 \
    libglib2.0-0 \
    libnspr4 \
    libnss3 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    poppler-utils \
    procps \
    python3 \
    python3-requests \
    python3-venv \
    sudo \
    ripgrep \
    unzip \
    wget \
    xxd \
    zip \
  && python3 -m venv --system-site-packages "${PYTHON_VENV}" \
  && "${PYTHON_VENV}/bin/python3" -m pip --version \
  && rm -rf /var/lib/apt/lists/*

# fd, pinned. Debian's own package is 8.6, and the runtime's find tool passes
# --no-require-git, which that version refuses: every search outside a git
# repository ended in "unexpected argument".
ARG FD_VERSION=10.3.0
RUN set -eu; \
  case "$(dpkg --print-architecture)" in \
    amd64) arch=x86_64; sum=2b6bfaae8c48f12050813c2ffe1884c61ea26e750d803df9c9114550a314cd14 ;; \
    arm64) arch=aarch64; sum=996b9b1366433b211cb3bbedba91c9dbce2431842144d925428ead0adf32020b ;; \
    *) echo "no fd build for this architecture" >&2; exit 1 ;; \
  esac; \
  name="fd-v${FD_VERSION}-${arch}-unknown-linux-musl"; \
  curl -fsSL --retry 5 -o /tmp/fd.tgz "https://github.com/sharkdp/fd/releases/download/v${FD_VERSION}/${name}.tar.gz"; \
  echo "${sum}  /tmp/fd.tgz" | sha256sum -c -; \
  tar -xzf /tmp/fd.tgz -C /usr/local/bin --strip-components=1 "${name}/fd"; \
  rm /tmp/fd.tgz; \
  fd --no-require-git --version

# The document toolbelt.
#
# Without it the agent reaches for the obvious library, gets ModuleNotFoundError
# and spends the user's tokens installing it by hand - once per container, since
# a runtime `pip install` is lost on the next recreate. Measured across the
# fleet, the misses were PIL, openpyxl, PyPDF2, oletools, bs4, python-pptx and
# pandas, in that order, and they landed on the people who came here to work
# with spreadsheets and scanned PDFs.
#
# --no-cache-dir is not optional: pip's cache would otherwise settle into this
# layer and roughly double what the install costs.
RUN "${PYTHON_VENV}/bin/pip" install --no-cache-dir \
    Pillow \
    PyPDF2 \
    beautifulsoup4 \
    chardet \
    dnspython \
    lxml \
    oletools \
    openpyxl \
    pandas \
    pdfplumber \
    psycopg2-binary \
    pypdf \
    python-docx \
    python-pptx

RUN echo "node ALL=(root) NOPASSWD: ALL" > /etc/sudoers.d/eggent-node \
  && chmod 440 /etc/sudoers.d/eggent-node

COPY package*.json ./
COPY scripts/patch-next.mjs ./scripts/
RUN npm ci --omit=dev

# The runtime knows each provider's models from a catalog shipped inside the
# SDK, and refreshes it into data/pi-agent/models-store.json. It takes the
# refreshed copy only when that is newer than the shipped one, compared by file
# mtime - which npm sets to install time, so a freshly built image always looks
# newer and the refreshed copy is thrown away. One workspace was left choosing
# from 271 of the 445 models its provider serves, and the model it had saved
# stopped resolving and was quietly answered by another one. Dating the shipped
# catalog back is what lets a refresh count.
RUN find /app/node_modules -path '*pi-ai/dist/providers/data/*.json' -exec touch -t 200001010000 {} +

# The pi packages every workspace loads, installed once here rather than on each
# workspace's first start. That install fetched the same packages from the
# registry one at a time and was 25 of the 46 seconds a new workspace took to
# answer its first request; ensure-pi-packages.mjs now copies this tree when a
# workspace has none yet and leaves every existing tree alone. The script comes
# from the context rather than the build output, so this layer is rebuilt only
# when the script or the dependencies change. The npm cache and temp files are
# kept out of /app/data, which is a mount at runtime and would hide them anyway.
#
# The versions are pinned here and only here. Unpinned, the seed took whatever
# was newest whenever package.json changed - a new npm script was enough - so
# new workspaces moved to a new major of an extension as a side effect of an
# unrelated commit. Raise a version in its own commit, after trying it. The
# workspace's settings still name the packages without versions, as before, so
# nothing already installed is touched by a change here.
ARG EGGENT_SEED_PI_PACKAGES="npm:pi-web-access@0.35.0 npm:pi-mcp-adapter@4.0.0 npm:@tintinweb/pi-subagents@0.19.0"
COPY scripts/ensure-pi-packages.mjs scripts/web-search-defaults.mjs ./scripts/
RUN PI_CODING_AGENT_DIR=/opt/eggent-pi-seed TMPDIR=/tmp npm_config_cache=/tmp/eggent-pi-seed-npm-cache \
    EGGENT_PI_PACKAGES="$EGGENT_SEED_PI_PACKAGES" \
    node ./scripts/ensure-pi-packages.mjs \
  && rm -rf /tmp/eggent-pi-seed-npm-cache \
  && chown -R node:node /opt/eggent-pi-seed

COPY --from=builder /app/.next ./.next
COPY --from=builder /app/next.config.mjs ./next.config.mjs
COPY --from=builder /app/scripts/docker-entrypoint.sh ./scripts/docker-entrypoint.sh
# `eggent-history`, the file history for the agent's shell and the terminal; the
# server puts this folder on the PATH of what it starts (lib/files/versions).
COPY --from=builder /app/scripts/bin ./scripts/bin
COPY --from=whisper /usr/local/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper /usr/local/lib/ /usr/local/lib/

# Next can emit server sourcemaps for middleware/edge bundles. They are useful
# for debugging but should not be shipped in enterprise/release images.
RUN find /app -name node_modules -prune -o -name '*.map' -type f -exec rm -f {} +

# Release hardening guardrails: the runtime image must not contain project
# source trees, git metadata, env files, or sourcemaps outside node_modules.
RUN for path in /app/src /app/app /app/components /app/hooks /app/store /app/.git /app/.env /app/.env.example /app/tsconfig.json /app/tsconfig.tsbuildinfo; do \
      if [ -e "$path" ]; then echo "Forbidden path in runtime image: $path" >&2; exit 1; fi; \
    done \
  && if find /app -path /app/node_modules -prune -o -name '*.map' -print -quit | grep -q .; then \
      echo "Forbidden sourcemap outside node_modules" >&2; \
      find /app -path /app/node_modules -prune -o -name '*.map' -print | head -20 >&2; \
      exit 1; \
    fi

RUN mkdir -p /app/data/tmp /app/data/models/whisper /app/data/ms-playwright /app/data/npm-cache /app/data/.cache \
  && chmod +x /app/scripts/docker-entrypoint.sh /app/scripts/ensure-pi-packages.mjs /app/scripts/bin/eggent-history /app/scripts/bin/eggent-browser \
  && chown -R node:node /app/data "${PYTHON_VENV}"

USER node
EXPOSE 3000

CMD ["/app/scripts/docker-entrypoint.sh"]
