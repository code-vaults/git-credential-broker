# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
#
# Two images, two roles:
#   client  the container-side helper and CLI, for an embedding image to COPY from
#   host    the broker, with gh, for running `gcb daemon`
#
# Local build:
#   docker build --target client -t code-vaults/gcb-client:dev .
#   docker build --target host   -t code-vaults/gcb-host:dev .

ARG NPM_REGISTRY=https://registry.npmmirror.com/

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
ARG NPM_REGISTRY
WORKDIR /src
# Node 26 no longer ships corepack; the package still provides it. Corepack and Yarn resolve through
# the npm mirror: Corepack does not read proxy variables Docker passes unless NODE_USE_ENV_PROXY is
# set, so a build host whose direct egress is reset would stall on repo.yarnpkg.com. The Corepack
# version is pinned and kept current by the custom manager in .renovaterc.
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} \
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  NPM_CONFIG_REGISTRY=${NPM_REGISTRY} \
  YARN_NPM_REGISTRY_SERVER=${NPM_REGISTRY}
RUN npm install -g corepack@0.37.0 && corepack enable
COPY package.json yarn.lock .yarnrc.yml tsconfig.json tsconfig.build.base.json tsconfig.build.json ./
COPY packages ./packages
COPY scripts ./scripts
RUN yarn install --immutable \
  && yarn build \
  && mkdir -p /packs \
  && npm pack ./packages/core ./packages/client ./packages/host --pack-destination /packs

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS client
ARG NPM_REGISTRY
COPY --from=build /packs /packs
RUN NPM_CONFIG_REGISTRY=${NPM_REGISTRY} npm install -g --omit=dev /packs/gcb-core-*.tgz /packs/gcb-client-*.tgz \
  && rm -rf /packs /root/.npm /tmp/* \
  && find /usr/local/lib/node_modules/gcb-*/lib -type f -name '*.map' -delete \
  && npm cache clean --force
ENTRYPOINT ["gcb"]

# The broker runs gh itself, against the App's token; this must not rely on a host gh install.
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS host-base
ARG APT_MIRROR=mirrors.aliyun.com
RUN --mount=type=cache,id=apt_cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=apt_lists,target=/var/lib/apt/lists,sharing=locked \
  rm -f /etc/apt/apt.conf.d/docker-clean \
 && echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache \
 && for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
      if [ -f "$f" ]; then sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" "$f"; fi; \
    done \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gh \
 && gh --version

FROM host-base AS host
ARG NPM_REGISTRY
COPY --from=build /packs /packs
RUN NPM_CONFIG_REGISTRY=${NPM_REGISTRY} npm install -g --omit=dev /packs/gcb-core-*.tgz /packs/gcb-host-*.tgz \
  && rm -rf /packs /root/.npm /tmp/* \
  && find /usr/local/lib/node_modules/gcb-*/lib -type f -name '*.map' -delete \
  && npm cache clean --force
CMD ["gcb", "daemon"]
