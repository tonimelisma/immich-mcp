FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 HOST=0.0.0.0
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# tini is PID 1: it reaps every orphan handed to it (Node would leave them as zombies) and passes
# signals on to Node. -s keeps that working under `docker run --init` too.
RUN apk add --no-cache tini && mkdir -p /data && chown node:node /data
COPY --chmod=755 docker/healthcheck /usr/local/bin/immich-mcp-healthcheck
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD ["immich-mcp-healthcheck"]
ENTRYPOINT ["/sbin/tini", "-s", "--", "docker-entrypoint.sh"]
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/index.js"]
