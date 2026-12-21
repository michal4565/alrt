ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.server.json tsconfig.ui.json vite.config.ts ./
COPY backend/ backend/
COPY frontend/ frontend/
RUN npm run typecheck && npm run build \
    && npm prune --omit=dev --no-audit --no-fund \
    && printf '{"type":"module","private":true}\n' > dist/package.json

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production PULSE_MODE=production PULSE_PORT=3626 PULSE_OPS_PORT=9090
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
# Local store (mount a volume here). Group 0 writable for the random user ID OpenShift assigns.
RUN mkdir -p /var/lib/orion-pulse && chown 1000:0 /var/lib/orion-pulse && chmod 2770 /var/lib/orion-pulse
VOLUME /var/lib/orion-pulse
USER 1000:1000
EXPOSE 3626 9090
CMD ["node", "dist/server/main.js"]
