# Runs safe-replay next to a backend in any language. See packages/standalone/README.md.
FROM node:24-alpine AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "@safe-replay/standalone..." \
 && pnpm --filter "@safe-replay/standalone..." build

FROM node:24-alpine
WORKDIR /app
COPY --from=build /repo/packages/standalone/dist/main.js ./main.mjs
COPY LICENSE ./
# Used when DATA_DIR=/data. Mount a volume here, or replays are lost with the container.
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null "http://127.0.0.1:$PORT/health" || exit 1
CMD ["node", "main.mjs"]
