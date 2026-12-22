# Build from repository root: docker compose build context `.` + dockerfile backend/Dockerfile
FROM node:26-alpine AS builder

WORKDIR /app

COPY backend/package*.json ./backend/
RUN cd backend && npm ci

COPY shared ./shared
COPY backend/tsconfig.json ./backend/
COPY backend/src ./backend/src

WORKDIR /app/backend
RUN npm run build

FROM node:26-alpine AS production

WORKDIR /app

RUN apk add --no-cache wget

COPY backend/package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/backend/dist ./dist
COPY backend/src/db/migrations ./dist/backend/src/db/migrations

ARG PORT=3000
ENV PORT=${PORT}

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -q --spider "http://127.0.0.1:${PORT}/api/health" || exit 1

CMD ["node", "dist/backend/src/app.js"]
