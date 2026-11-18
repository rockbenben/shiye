FROM node:26-bookworm-slim AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY desktop/package.json desktop/

FROM manifests AS build
RUN npm ci --workspace server --workspace web --include-workspace-root --no-audit --no-fund
COPY server/ server/
COPY web/ web/
COPY desktop/src/ desktop/src/
RUN npm run build

FROM manifests AS production-deps
RUN npm ci --workspace server --omit=dev --no-audit --no-fund

FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production LAN=1 NO_OPEN=1 OUTBOX_POLL=1 AUTO_EXPAND_DEFAULT=0 DEVICE_CONFIG=/config/device.json
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=production-deps /app/server ./server
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist
COPY AGENTS.md ./
COPY workflows/ workflows/
RUN mkdir data /config && chown node:node data /config
USER node
EXPOSE 30035
CMD ["node", "server/dist/index.js"]
