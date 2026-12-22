# Build from the repository root: docker build -f deploy/Dockerfile .

# The web client is the same for every platform, so it is built once, on the
# machine's own platform. The executable below embeds the result.
FROM --platform=$BUILDPLATFORM node:24.21.0-trixie-slim AS web
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
RUN npm run build

FROM rust:1.93.1-trixie AS build
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
COPY Cargo.toml Cargo.lock ./
COPY server ./server
COPY --from=web /build/web/dist ./web/dist
RUN cargo build --locked --release -p portal

FROM debian:trixie-slim
ARG PORTAL_VERSION=0.7.0
LABEL org.opencontainers.image.title="Portal" \
      org.opencontainers.image.source="https://github.com/digitalpals/portal" \
      org.opencontainers.image.version="${PORTAL_VERSION}" \
      io.portal.api-version="2" \
      io.portal.deployment-protocol="1"
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl openssh-client dtach tmux bsdutils libssl3t64 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 portal \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/portal --no-create-home --shell /usr/sbin/nologin portal \
    && install -d -o 10001 -g 10001 -m 0700 /var/lib/portal /run/portal
COPY --from=build /build/target/release/portal /usr/local/bin/portal
USER 10001:10001
ENV PORTAL_STATE_DIR=/var/lib/portal \
    PORTAL_RUN_DIR=/run/portal \
    PORTAL_MAX_LOG_BYTES=16777216 \
    HOME=/var/lib/portal
ENTRYPOINT ["/usr/local/bin/portal"]
CMD ["web", "--bind", "127.0.0.1:8080"]
