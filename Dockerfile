FROM node:22-slim AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build
# Download + condense Barcelona noise and heritage layers (optional; failures only skip a layer)
RUN mkdir -p data && (node dist/scripts/prepare-data.js || echo "prepare-data failed; layers disabled")
# Compact metro/rail exits for "2 min from Verdaguer" clues
COPY public-data/transit.json.gz ./data/transit.json.gz
# Barcelona barri polygons for the listing's neighbourhood
COPY public-data/barris.json.gz ./data/barris.json.gz
# Static Barcelona building index (radius mode without live Cadastre map requests)
COPY public-data/parcels-summary.json.gz ./data/parcels-summary.json.gz
RUN npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 DATA_DIR=/app/data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/data ./data
COPY package.json ./
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.js"]
