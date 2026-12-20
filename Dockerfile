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

RUN groupadd --gid 10001 switchboard \
  && useradd --uid 10001 --gid 10001 --shell /usr/sbin/nologin --create-home switchboard

COPY --from=builder --chown=switchboard:switchboard /app/package.json ./package.json
COPY --from=builder --chown=switchboard:switchboard /app/node_modules ./node_modules
COPY --from=builder --chown=switchboard:switchboard /app/dist ./dist
COPY --chown=switchboard:switchboard public ./public
COPY --chown=switchboard:switchboard migrations ./migrations
COPY --chown=switchboard:switchboard templates ./templates

USER switchboard
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.SWITCHBOARD_PORT||3000)+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/src/index.js"]
