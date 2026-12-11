# Self-hosted Papyr: the web app plus the Rust end-to-end encrypted relay, in
# one distroless container (#4, #92).
#
#   docker compose up -d          then open http://localhost:8787
#
# Secure links need HTTPS anywhere but localhost; see docs/self-hosting.md
# for the Caddy profile in docker-compose.yml.

# ---- Rust E2EE relay binary (#4) -------------------------------------------
# Built on Debian 12 Bookworm to match the distroless/cc-debian12 runtime's
# glibc. Uses 100% pure-Rust crypto, HTTP, WebSocket and gzip crates so the
# final image ships zero Node.js and zero shell.
FROM rust:1.100.1-slim-bookworm AS relay-build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY papyr-core ./papyr-core
COPY papyr-relay ./papyr-relay
COPY src-tauri ./src-tauri
RUN cargo build --release --locked --bin papyr-relay \
 && strip target/release/papyr-relay

# ---- In-browser LaTeX: the TeX engine and TeX tree (#35) ----------------
# Fetched and built here, in a stage of its own, so a source change does not
# redo a ~230-package download, and copied into dist/texlive by one line in
# the web stage below. scripts/fetch-texlive.mjs checks every download
# against SHA-256 sums pinned in scripts/texlive/texlive-lock.json, and the
# running app then serves the result itself and contacts nobody.
# The stage needs xz (TeX Live ships .tar.xz) and network access at build
# time only. To skip it (an image without browser compiling), build with
# --build-arg TEXLIVE=0: the app then says its server provides no engine.
# The same stage fetches the engine's Corresponding Source (SwiftLaTeX at its
# release tag, pinned by SHA-256) and Papyr's patch to it, which the image
# serves in /source/ next to Papyr's own source: the engine is AGPL-3.0
# object code with pdfTeX under the GPL, so conveying it means offering that
# source.
FROM node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS texlive
ARG TEXLIVE=1
RUN apt-get update \
 && apt-get install -y --no-install-recommends xz-utils ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /texlive-build
COPY scripts/fetch-texlive.mjs ./scripts/
COPY scripts/texlive ./scripts/texlive
RUN mkdir -p /out/source && cp scripts/texlive/SOURCE-README.notexlive.txt /out/source/README.txt
# The cache mount keeps the checksum-verified downloads between builds, so
# changing the lock re-fetches only what changed, not all ~230 archives.
RUN --mount=type=cache,target=/texlive-cache \
    mkdir -p /out/texlive \
 && if [ "$TEXLIVE" = "1" ]; then \
      TEXLIVE_CACHE=/texlive-cache node scripts/fetch-texlive.mjs --out /out/texlive --source-out /out/source; \
    fi

FROM node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# The image is object code of an AGPL-3.0 program (minified JS, papyr-core
# wasm, and the compiled Rust papyr-relay binary), so the image carries its
# own Corresponding Source, served at /source/papyr-source.tar.gz (#101).
# Fixed mtime, owner and order, and gzip -n, so the same source gives the
# same archive.
RUN version="$(node -p 'require("./package.json").version')" \
 && mkdir -p /out/source \
 && tar --sort=name --mtime='2000-01-01 00:00:00Z' --owner=0 --group=0 --numeric-owner \
        --exclude=./node_modules --exclude='./*/node_modules' \
        --transform="s,^\.,papyr-${version}," \
        -cf - . | gzip -n -9 > /out/source/papyr-source.tar.gz \
 && echo "$version" > /out/source/VERSION
# No sign-in gate, and secure links default to the relay that serves the page.
ENV VITE_SELF_HOSTED=1 \
    VITE_RELAY_URL=same-origin
RUN npm run build
# The TeX engine and tree for in-browser compiling (#35), from the stage above.
# Before the notices are generated: THIRD_PARTY_LICENSES.txt covers what is
# in dist/texlive, read from its licenses.json.
COPY --from=texlive /out/texlive ./dist/texlive
RUN node scripts/third-party-licenses.mjs dist/THIRD_PARTY_LICENSES.txt \
 && cp LICENSE dist/LICENSE.txt \
 && mv /out/source dist/source
# The engine's source and Papyr's patch to it, and the README that lists every
# archive in /source/ (#35). Replaces nothing: papyr-source.tar.gz stays.
COPY --from=texlive /out/source/ ./dist/source/

# An empty /data owned by uid 1000, for the runtime stage, which has no
# shell to mkdir and chown with.
RUN mkdir -p /out/data

# Runtime: distroless/cc (#4, #112). Ships only the compiled Rust papyr-relay
# binary, static web assets, and glibc/libgcc: no Node.js, no shell, no
# package manager, no coreutils.
#
# Pinned by digest like the build stages. To update, run
#   docker pull gcr.io/distroless/cc-debian12:nonroot
#   docker inspect --format '{{index .RepoDigests 0}}' gcr.io/distroless/cc-debian12:nonroot
# and replace the digest below.
FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
COPY --from=relay-build /build/target/release/papyr-relay /usr/local/bin/papyr-relay
ENV HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    STATIC_DIR=/app/dist
WORKDIR /app
COPY LICENSE ./LICENSE
COPY --from=web /app/dist ./dist
# uid 1000, not distroless's nonroot (65532): earlier images ran as uid 1000,
# so existing papyr-data volumes hold files owned by 1000 and remain writable
# across upgrades.
COPY --from=web --chown=1000:1000 /out/data /data
USER 1000:1000
VOLUME /data
EXPOSE 8787
# Built-in HTTP /healthz probe (no shell, curl, or Node.js required).
HEALTHCHECK --interval=30s --timeout=3s \
  CMD ["/usr/local/bin/papyr-relay", "--healthcheck"]
CMD ["/usr/local/bin/papyr-relay"]
