FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN mkdir -p /app/coordinator-logs /app/logs

EXPOSE 3000

CMD ["node", "src/server.js"]
