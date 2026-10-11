FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build:node

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY public ./public
# Check the final image tree, after COPY, before allowing a release build.
RUN node --input-type=module -e "import { readdirSync } from 'node:fs'; const files = readdirSync('dist/client', { recursive: true }); for (const suffix of ['.js.gz', '.js.br', '.css.gz', '.css.br']) if (!files.some(file => file.endsWith(suffix))) throw new Error('Missing compressed assets: ' + suffix);"
RUN chmod -R a+rX dist public
USER node
EXPOSE 8080
CMD ["node", "node_modules/vinext/dist/cli.js", "start"]
