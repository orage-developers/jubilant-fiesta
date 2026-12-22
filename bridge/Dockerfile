# Scout browser bridge. No npm dependencies: Node's standard library only.
FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

# Runs as the image's unprivileged "node" user. /data holds profiles.json.
RUN mkdir -p /data && chown node:node /data
USER node

ENV NODE_ENV=production \
    PORT=8790

EXPOSE 8790

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

CMD ["node", "src/server.js"]
