FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
COPY nx.json tsconfig.base.json tsconfig.json jest.preset.js jest.config.ts ./
RUN npm ci --ignore-scripts

FROM deps AS build
COPY . .
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
EXPOSE 8080
CMD ["node", "dist/apps/E-Commerce-BG/main.js"]
