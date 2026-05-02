# Single process: Express proxies Orthanc + serves Vite production build (dist/).
FROM node:20-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 3847

CMD ["npm", "start"]
