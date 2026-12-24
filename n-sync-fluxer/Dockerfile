FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY n-sync-discord/package.json n-sync-discord/
COPY n-sync-fluxer/package.json n-sync-fluxer/
COPY n-sync-mooted/package.json n-sync-mooted/
RUN npm install --no-audit --no-fund
COPY n-sync-fluxer/tsconfig.json n-sync-fluxer/
COPY n-sync-fluxer/src n-sync-fluxer/src
COPY n-sync-fluxer/test n-sync-fluxer/test
RUN npm run build -w n-sync-fluxer

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/n-sync-fluxer/package.json ./n-sync-fluxer/package.json
COPY --from=build /app/n-sync-fluxer/dist ./n-sync-fluxer/dist
CMD ["node", "n-sync-fluxer/dist/src/index.js"]
