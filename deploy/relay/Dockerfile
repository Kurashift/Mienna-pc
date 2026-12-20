# Mienna Relay 独立轻量同步中继镜像
# 在仓库根目录构建：
#   docker build -f deploy/relay/Dockerfile -t mienna-relay:latest .

FROM rust:1.85-alpine AS builder
RUN apk add --no-cache musl-dev
WORKDIR /src

COPY Cargo.toml Cargo.lock ./
COPY crates/mienna-relay ./crates/mienna-relay

# 仅保留 mienna-relay 作为构建成员，避免拉取桌面端依赖
RUN printf '[workspace]\nresolver = "2"\nmembers = ["crates/mienna-relay"]\n\n[workspace.package]\nversion = "0.1.2"\nedition = "2021"\nlicense = "MIT"\n' > Cargo.toml \
    && cargo build --release --package mienna-relay

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata \
    && adduser -D -u 10001 mienna
USER mienna
WORKDIR /app

COPY --from=builder /src/target/release/mienna-relay /usr/local/bin/mienna-relay

ENV MIENNA_RELAY_BIND=0.0.0.0:8787 \
    MIENNA_RELAY_DATA_DIR=/data \
    MIENNA_RELAY_TLS=on \
    MIENNA_RELAY_MAX_ROOM_MB=200 \
    MIENNA_RELAY_MAX_TOTAL_MB=2048 \
    MIENNA_RELAY_MAX_ROOMS=500

VOLUME ["/data"]
EXPOSE 8787

ENTRYPOINT ["/usr/local/bin/mienna-relay"]
