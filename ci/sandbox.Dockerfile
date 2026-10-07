# Default CI runner: Node.js 24 and Git on Debian Trixie, nothing else.
FROM node:24-trixie-slim
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir /workspace
CMD ["sleep", "infinity"]
