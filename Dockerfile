FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV BLOB_DIR=/var/lib/biramail/blobs
RUN mkdir -p /var/lib/biramail/blobs && chown -R node:node /var/lib/biramail
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
# Compose files and proxy configs that `biramail setup` copies into an install folder.
COPY install ./install
USER node
VOLUME /var/lib/biramail
# HTTP API, MX (host 25), submission (587, 465), IMAP (143, 993), POP3 (995)
EXPOSE 3000 2525 2587 2465 2143 2993 2995
CMD ["node", "dist/index.js"]
