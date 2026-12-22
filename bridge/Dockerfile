# Scout browser bridge: MCP for the agents, Scout vault, browser profiles,
# and a headless Chromium the agents drive (BROWSER_ENGINE=agent, default).
FROM node:22-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production \
    PORT=8790

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
 && npx playwright-core install --with-deps --only-shell chromium \
 && rm -rf /root/.npm /var/lib/apt/lists/*
COPY src ./src

# Runs as the image's unprivileged "node" user. /data holds profiles.json and
# the browser profiles (sign-ins).
RUN mkdir -p /data/profiles && chown -R node:node /data
USER node

EXPOSE 8790

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "src/server.js"]
