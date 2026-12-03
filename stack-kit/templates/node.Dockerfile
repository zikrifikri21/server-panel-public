# Node.js (express, hapi, fastify, nest, ...). Context = folder app; perintah jalan diisi stack.sh
ARG NODE=22
FROM node:${NODE}-alpine

ARG APP_UID=1000
ARG APP_GID=1000
ENV HOME=/tmp npm_config_cache=/tmp/.npm
WORKDIR /app
RUN chown ${APP_UID}:${APP_GID} /app
USER ${APP_UID}:${APP_GID}

COPY --chown=${APP_UID}:${APP_GID} . .
# devDependencies ikut dipasang untuk "build" (typescript, vite, ...), lalu dibuang
RUN if [ -f package-lock.json ]; then npm ci --include=dev; else npm install --include=dev; fi \
    && if grep -q '"build"[[:space:]]*:' package.json; then npm run build; fi \
    && npm prune --omit=dev

ENV NODE_ENV=production
EXPOSE 3000
