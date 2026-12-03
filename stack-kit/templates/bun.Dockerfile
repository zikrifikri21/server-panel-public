# Bun (elysia, hono, ...). Context = folder app; perintah jalan diisi stack.sh
ARG BUN=1
FROM oven/bun:${BUN}-alpine

ARG APP_UID=1000
ARG APP_GID=1000
ENV HOME=/tmp
WORKDIR /app
RUN chown ${APP_UID}:${APP_GID} /app
USER ${APP_UID}:${APP_GID}

COPY --chown=${APP_UID}:${APP_GID} . .
RUN bun install \
    && if grep -q '"build"[[:space:]]*:' package.json; then bun run build; fi

ENV NODE_ENV=production
EXPOSE 3000
