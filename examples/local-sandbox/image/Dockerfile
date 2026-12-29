# The default image of the sandboxes, t3-sandbox:latest. `bin/host-setup.mjs install` builds it.
#
# Every sandbox image needs: a user `agent` with the home folder /home/agent, a folder /workspace that this user may
# write, and sh, tar, curl and Node.js on PATH. There is no sudo: a system package belongs in the image.
FROM ubuntu:24.04

RUN set -eu; \
  export DEBIAN_FRONTEND=noninteractive; \
  apt-get update; \
  apt-get install -y --no-install-recommends ca-certificates curl; \
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key -o /etc/apt/keyrings/nodesource.asc; \
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/github-cli.gpg; \
  chmod 644 /etc/apt/keyrings/*; \
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list; \
  echo "deb [signed-by=/etc/apt/keyrings/github-cli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list; \
  apt-get update; \
  apt-get install -y --no-install-recommends nodejs gh git openssh-client gcc g++ make libc6-dev pkg-config procps unzip xz-utils; \
  rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/*.log /usr/share/doc/*; \
  userdel -r ubuntu; \
  useradd --uid 1000 --create-home --shell /bin/bash agent; \
  install -d -o agent -g agent /workspace /opt/rust

# The home folder of a sandbox comes from the template, so what belongs to the image lies outside it. npm's global
# packages go into the home folder: a CLI installed that way in the template is there in every sandbox.
ENV LANG=C.UTF-8 \
  RUSTUP_HOME=/opt/rust/rustup \
  CARGO_HOME=/opt/rust/cargo \
  NPM_CONFIG_PREFIX=/home/agent/.npm-global \
  PATH=/home/agent/.local/bin:/home/agent/.npm-global/bin:/opt/rust/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER agent
WORKDIR /workspace

# rustup without a toolchain: a project's rust-toolchain file, or `rustup default stable`, brings the one it needs.
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --default-toolchain none
