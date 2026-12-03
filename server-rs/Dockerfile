FROM rust:1-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates perl && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src src
COPY sql sql
RUN cargo build --locked --release

FROM debian:stable-slim AS ffmpeg-build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl nasm xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /ffmpeg
# FFmpeg n7.1.6, pinned to the upstream release tarball.
RUN curl -fsSL --retry 3 https://ffmpeg.org/releases/ffmpeg-7.1.6.tar.xz -o ffmpeg.tar.xz \
    && echo "d1406dea139dba8b99409d78222272fe25fe30cc5dad7e11c70874f45e4ed17f  ffmpeg.tar.xz" | sha256sum -c - \
    && tar -xJf ffmpeg.tar.xz --strip-components=1 \
    && rm ffmpeg.tar.xz
# files::voice reads local WebM/Opus or M4A/AAC and writes mono s16le to stdout.
# The ffmpeg CLI selects its own internal format and trim filters.
RUN ./configure --disable-everything --disable-autodetect --disable-doc --disable-network \
      --enable-small --enable-static --disable-shared --disable-ffplay --disable-ffprobe \
      --disable-avdevice --disable-swscale --disable-postproc \
      --enable-protocol=file,pipe --enable-demuxer=matroska,mov \
      --enable-decoder=opus,aac --enable-parser=opus,aac --enable-filter=aresample \
      --enable-encoder=pcm_s16le --enable-muxer=pcm_s16le \
    && make -j"$(nproc)" ffmpeg

FROM debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
    && install -d -o 10001 -g 10001 /app/public/uploads
WORKDIR /app
# Keep freed scrypt work buffers out of the idle resident set.
ENV MALLOC_MMAP_THRESHOLD_=65536 MALLOC_TRIM_THRESHOLD_=65536
COPY --from=build /build/target/release/hlchat-server /usr/local/bin/hlchat-server
COPY --from=ffmpeg-build /ffmpeg/ffmpeg /usr/local/bin/ffmpeg
USER 10001:10001
EXPOSE 17656
HEALTHCHECK --interval=30s --timeout=5s CMD curl --fail --silent "http://127.0.0.1:${PORT:-17656}/readyz" || exit 1
ENTRYPOINT ["hlchat-server"]
