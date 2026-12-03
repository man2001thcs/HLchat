FROM rust:1-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates perl && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src src
COPY sql sql
RUN cargo build --locked --release

FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg && rm -rf /var/lib/apt/lists/* \
    && install -d -o 10001 -g 10001 /app/public/uploads
WORKDIR /app
# Keep freed scrypt work buffers out of the idle resident set.
ENV MALLOC_MMAP_THRESHOLD_=65536 MALLOC_TRIM_THRESHOLD_=65536
COPY --from=build /build/target/release/hlchat-server /usr/local/bin/hlchat-server
USER 10001:10001
EXPOSE 17656
HEALTHCHECK --interval=30s --timeout=5s CMD curl --fail --silent "http://127.0.0.1:${PORT:-17656}/readyz" || exit 1
ENTRYPOINT ["hlchat-server"]
