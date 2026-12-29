FROM node:22-alpine

WORKDIR /app

# Install native build dependencies required by sharp on Alpine if needed
RUN apk add --no-cache vips-dev

COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN mkdir -p /app/public/uploads /app/backups

ENV NODE_ENV=production
ENV PORT=3080

EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3080/api/health || exit 1

CMD ["node", "src/server.js"]
