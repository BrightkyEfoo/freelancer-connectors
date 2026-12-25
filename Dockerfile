# One image for both services: the gateway (default command) and the WhatsApp bridge.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY linkedin-mcp/package.json linkedin-mcp/
COPY facebook-mcp/package.json facebook-mcp/
COPY whatsapp-mcp/package.json whatsapp-mcp/
COPY gateway/package.json gateway/
RUN npm ci --no-audit --no-fund
COPY linkedin-mcp linkedin-mcp
COPY facebook-mcp facebook-mcp
COPY whatsapp-mcp whatsapp-mcp
COPY gateway gateway
RUN npm run build && npm prune --omit=dev && rm -rf */src gateway/dist/*.test.js

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    FREELANCER_CONNECTORS_DIR=/data \
    TZ=Africa/Douala
WORKDIR /app
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--no-warnings", "gateway/dist/main.js"]
