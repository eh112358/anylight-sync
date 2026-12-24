# Build stage: compile TypeScript to JavaScript
FROM node:20-alpine AS builder
WORKDIR /app

# better-sqlite3 is a native module. Prebuilds cover musl, and these packages
# are the fallback when a prebuild is missing for this Node version.
RUN apk add --no-cache python3 make g++

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src/ ./src/
RUN npm run build

# Runtime stage: only include what's needed to run
FROM node:20-alpine AS runtime
WORKDIR /app

RUN apk add --no-cache python3 make g++ \
  && addgroup -S appgroup \
  && adduser -S appuser -G appgroup

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
  && apk del python3 make g++

COPY --from=builder /app/dist ./dist

# SQLite state, AnyList credentials, Skylight refresh token, and the liveness
# heartbeat live here. Mount a volume at /data.
RUN mkdir -p /data && chown appuser:appgroup /data

USER appuser

ENV NODE_ENV=production

CMD ["node", "dist/index.js"]
