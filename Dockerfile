FROM node:24-bookworm
RUN npm install --global @openai/codex@0.172.0 && git --version && codex --version
ENV CODEX_HOME=/session
WORKDIR /work
