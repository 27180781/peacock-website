FROM node:22-alpine
ENV NODE_ENV=production PORT=80
WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev && npm cache clean --force
COPY server/ ./server/
COPY site/ ./site/
COPY cloudflare/ ./cloudflare/
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD wget -qO- http://127.0.0.1/api/health >/dev/null || exit 1
CMD ["node", "server/server.mjs"]
