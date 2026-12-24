FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY n-sync-discord/package.json n-sync-discord/
COPY n-sync-fluxer/package.json n-sync-fluxer/
COPY n-sync-mooted/package.json n-sync-mooted/
RUN npm install --no-audit --no-fund
COPY n-sync-mooted/tsconfig.json n-sync-mooted/
COPY n-sync-mooted/src n-sync-mooted/src
COPY n-sync-mooted/test n-sync-mooted/test
RUN npm run build -w n-sync-mooted

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/n-sync-mooted/package.json ./n-sync-mooted/package.json
COPY --from=build /app/n-sync-mooted/dist ./n-sync-mooted/dist
CMD ["node", "n-sync-mooted/dist/src/index.js"]
