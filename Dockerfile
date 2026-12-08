# syntax=docker/dockerfile:1
# One image runs both processes: `node dist/main.js` (web + /mcp) and `node dist/worker-main.js`.
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM node:22-bookworm-slim
# ffmpeg/ffprobe: video conversion and make_video. Fonts for captions, cards and graphics:
# Inter (Latin) and DejaVu (also Arabic script, so Urdu captions render).
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates tini \
     fonts-inter fonts-dejavu-core fontconfig \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=build /app/node_modules ./node_modules
# render_graphic: Chromium's headless shell, the revision this playwright-core version expects,
# with its system libraries. Runs as the unprivileged node user, JavaScript off, offline.
RUN node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
  && rm -rf /var/lib/apt/lists/* && chmod -R a+rX /ms-playwright
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
