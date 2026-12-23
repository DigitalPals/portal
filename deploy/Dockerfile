# Build from the repository root: docker build -f deploy/Dockerfile .

# The web client is the same for every platform, so it is built once, on the
# machine's own platform. The executable below embeds the result.
FROM --platform=$BUILDPLATFORM node:24.21.0-trixie-slim AS web
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
RUN npm run build

# Compiled on the machine's own platform for the other one: an emulated compiler takes hours.
FROM --platform=$BUILDPLATFORM rust:1.93.1-trixie AS build
ARG BUILDARCH TARGETARCH
WORKDIR /build
RUN case "$TARGETARCH" in \
      amd64) cpu=x86_64; package=x86-64 ;; \
      arm64) cpu=aarch64; package=aarch64 ;; \
      *) echo "Portal has no image for $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && if [ "$BUILDARCH" != "$TARGETARCH" ]; then \
      apt-get update && apt-get install -y --no-install-recommends "gcc-$package-linux-gnu" "libc6-dev-$TARGETARCH-cross" \
      && rm -rf /var/lib/apt/lists/*; fi \
    && rustup target add "$cpu-unknown-linux-gnu" \
    && printf '[build]\ntarget = "%s-unknown-linux-gnu"\n[target.%s-unknown-linux-gnu]\nlinker = "%s-linux-gnu-gcc"\n' "$cpu" "$cpu" "$cpu" > "$CARGO_HOME/config.toml"
COPY Cargo.toml Cargo.lock ./
COPY server ./server
COPY --from=web /build/web/dist ./web/dist
RUN cargo build --locked --release -p portal && cp target/*-unknown-linux-gnu/release/portal /portal

FROM debian:trixie-slim
ARG PORTAL_VERSION=0.8.0
LABEL org.opencontainers.image.title="Portal" \
      org.opencontainers.image.source="https://github.com/digitalpals/portal" \
      org.opencontainers.image.version="${PORTAL_VERSION}" \
      io.portal.api-version="2" \
      io.portal.deployment-protocol="1" \
      io.portal.keeper-protocols="1"
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl openssh-client dtach tmux bsdutils libssl3t64 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 portal \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/portal --no-create-home --shell /usr/sbin/nologin portal \
    && install -d -o 10001 -g 10001 -m 0700 /var/lib/portal /run/portal
COPY --from=build /portal /usr/local/bin/portal
USER 10001:10001
ENV PORTAL_STATE_DIR=/var/lib/portal \
    PORTAL_RUN_DIR=/run/portal \
    PORTAL_MAX_LOG_BYTES=16777216 \
    HOME=/var/lib/portal
ENTRYPOINT ["/usr/local/bin/portal"]
CMD ["web", "--bind", "127.0.0.1:8080"]
