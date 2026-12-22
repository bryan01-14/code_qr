# Image de production : Node 22 (SQLite intégré), sans outils de développement.
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
# La base de données vit dans /data : montez-y un disque persistant.
RUN mkdir -p /data && chown node:node /data
ENV DB_FILE=/data/data.sqlite PORT=3000
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "src/server.js"]
