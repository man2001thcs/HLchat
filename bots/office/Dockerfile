FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY bots/office/package.json bots/office/
RUN npm ci --workspace bots/office --omit=dev --no-audit --no-fund
COPY bots/office/src/ bots/office/src/
COPY bots/office/fonts/ bots/office/fonts/
USER node
CMD ["node", "bots/office/src/main.ts"]
