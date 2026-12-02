FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
RUN npm ci --workspace server --no-audit --no-fund
COPY server/src server/src
RUN npm run build --workspace server
RUN npm prune --workspace server --omit=dev --no-audit --no-fund

FROM node:22-alpine
RUN apk add --no-cache ffmpeg
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/dist ./server/dist
COPY deploy/init-chat-db.mjs ./deploy/init-chat-db.mjs
WORKDIR /app/server
RUN mkdir -p public/uploads && chown -R node:node public
USER node
EXPOSE 17656
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD node -e 'fetch("http://127.0.0.1:"+(process.env.PORT||17656)+"/readyz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'
CMD ["node", "dist/server.mjs"]
