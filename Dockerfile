FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY scripts/build.mjs scripts/build.mjs
COPY fixtures/ fixtures/
COPY src/ src/
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY config/ config/
COPY scripts/variation-scores.cjs scripts/variation-scores.cjs
RUN mkdir -p data music && chown node:node data
USER node
EXPOSE 3000
# Host loopback traffic arrives through the container's IPv4 bridge gateway.
CMD ["sh", "-ec", "export DIRECTOR_DOCKER_GATEWAY=$(ip -4 route show default | awk 'NR == 1 {print $3}'); test -n \"$DIRECTOR_DOCKER_GATEWAY\"; exec node --enable-source-maps dist/server.js"]
