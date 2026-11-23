# Build from the repo root:  docker build -t workshop/playground:1.0 -f playground/Dockerfile .
FROM node:22-alpine
WORKDIR /app
COPY playground/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY playground/ ./
COPY manifests/ ./manifests/
USER node
EXPOSE 3000
CMD ["node", "server.js"]
