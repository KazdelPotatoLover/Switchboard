# syntax=docker/dockerfile:1

FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN groupadd --gid 10001 preflight \
  && useradd --uid 10001 --gid 10001 --shell /usr/sbin/nologin --create-home preflight

COPY --from=builder --chown=preflight:preflight /app/package.json ./package.json
COPY --from=builder --chown=preflight:preflight /app/node_modules ./node_modules
COPY --from=builder --chown=preflight:preflight /app/dist ./dist
COPY --chown=preflight:preflight public ./public
COPY --chown=preflight:preflight migrations ./migrations
COPY --chown=preflight:preflight templates ./templates

USER preflight
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PREFLIGHT_PORT||3000)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/src/index.js"]
