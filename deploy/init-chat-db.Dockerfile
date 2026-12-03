FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY contract/package.json contract/
RUN npm ci --workspace contract --omit=dev --no-audit --no-fund
COPY deploy/init-chat-db.mjs deploy/
USER node
CMD ["node", "deploy/init-chat-db.mjs"]
