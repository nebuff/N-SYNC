FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY n-sync-discord/package.json n-sync-discord/
COPY n-sync-fluxer/package.json n-sync-fluxer/
COPY n-sync-mooted/package.json n-sync-mooted/
RUN npm install --no-audit --no-fund
COPY n-sync-discord/tsconfig.json n-sync-discord/
COPY n-sync-discord/src n-sync-discord/src
COPY n-sync-discord/test n-sync-discord/test
RUN npm run build -w n-sync-discord

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/n-sync-discord/package.json ./n-sync-discord/package.json
COPY --from=build /app/n-sync-discord/dist ./n-sync-discord/dist
CMD ["node", "n-sync-discord/dist/src/index.js"]
