FROM node:22-alpine
WORKDIR /app
COPY package.json tsconfig.json tsconfig.ui.json vite.config.ts ./
COPY src ./src
COPY ui ./ui
RUN npm install && npm run build
ENTRYPOINT ["node", "dist/cli.js", "mcp"]
