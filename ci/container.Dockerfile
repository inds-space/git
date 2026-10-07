# Optional CI runner: a fuller toolchain for builds that need compilers,
# Python or common CLI tools. Runs on a larger instance than the sandbox.
FROM node:24-trixie
RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    build-essential ca-certificates curl git jq pkg-config python3 python3-pip python3-venv unzip xz-utils zip \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && mkdir /workspace
CMD ["sleep", "infinity"]
