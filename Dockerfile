# Self-hosted Papyr: the web app plus the end-to-end encrypted relay, in
# one container (#92).
#
#   docker compose up -d          then open http://localhost:8787
#
# Secure links need HTTPS anywhere but localhost; see docs/self-hosting.md
# for the Caddy profile in docker-compose.yml.

# Node 22 LTS: Node 20 stopped getting security fixes on 2026-04-30 (#101).
# Pinned by digest so a rebuild gets the same base, and so a base update is
# a reviewed change rather than whatever the tag points at that day. To
# update, run
#   docker pull node:22-bookworm-slim
#   docker inspect --format '{{index .RepoDigests 0}}' node:22-bookworm-slim
# and replace the digest in all three build-stage FROM lines (relay-deps,
# texlive, web). The runtime stage has its own base and update note further
# down.

# The relay's runtime dependencies come first so the web stage can list
# their licenses alongside the bundle's.
FROM node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee AS relay-deps
WORKDIR /relay
COPY relay/package.json relay/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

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
# The image is object code of an AGPL-3.0 program (minified JS and the
# papyr-core wasm) and the repository is not public, so the image carries
# its own Corresponding Source, served at /source/papyr-source.tar.gz (#101).
# It is taken from the build context before anything is built, so it is
# exactly the source this image was built from; .dockerignore keeps
# dependencies, build output and local files out of it. Fixed mtime, owner
# and order, and gzip -n, so the same source gives the same archive.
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
# License texts for what the image ships: the bundled packages, the fonts,
# and the relay's node_modules (#101).
COPY --from=relay-deps /relay/node_modules ./relay/node_modules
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

# Runtime: distroless (#112). The relay only ever runs `node
# relay/server.mjs`, so the image needs Node and the C/C++ runtime it links
# against, and nothing else: no shell, no package manager, no apt or dpkg,
# no coreutils. On bookworm-slim, even with npm and yarn removed (#101),
# Trivy reported 38 HIGH/CRITICAL findings in Debian packages with no fix,
# nearly all in packages the relay never loads.
#
# The base is distroless/cc (glibc, libstdc++, libgcc), and Node is the
# binary from the pinned build image above. gcr.io/distroless/nodejs22 was
# tried first: it works the same, but its Node lagged the official release
# (22.22.0 with OpenSSL 3.5.4, against 22.23.5 with 3.5.9 here) and its
# Debian packages were older too (7 HIGH/CRITICAL against 1). Taking Node
# from the build image keeps the runtime and the build on one reviewed
# Node. The official binary links OpenSSL statically, so the libssl3
# package in the base is not loaded by the relay.
#
# Pinned by digest like the build stages. To update, run
#   docker pull gcr.io/distroless/cc-debian12:nonroot
#   docker inspect --format '{{index .RepoDigests 0}}' gcr.io/distroless/cc-debian12:nonroot
# and replace the digest below. Updating the build stages' digest updates
# Node here too.
FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
COPY --from=relay-deps /usr/local/bin/node /usr/local/bin/node
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    STATIC_DIR=/app/dist
WORKDIR /app
COPY LICENSE ./LICENSE
COPY --from=relay-deps /relay/node_modules ./relay/node_modules
# Every relay module, not a list of names: a new module left off a list
# shipped an image whose relay could not start (#107).
COPY relay/package.json relay/*.mjs ./relay/
COPY --from=web /app/dist ./dist
# uid 1000, not distroless's nonroot (65532): earlier images ran as the
# node user (1000), so existing papyr-data volumes hold files owned by
# 1000, and a different uid could not write to them after an upgrade.
COPY --from=web --chown=1000:1000 /out/data /data
USER 1000:1000
VOLUME /data
EXPOSE 8787
# Exec form: there is no shell to run a string command with.
HEALTHCHECK --interval=30s --timeout=3s \
  CMD ["/usr/local/bin/node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["/usr/local/bin/node", "relay/server.mjs"]
