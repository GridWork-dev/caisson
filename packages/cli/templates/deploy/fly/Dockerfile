# {{projectName}} — Fly.io deploy image. Single-stage Bun build for a single-package repo: it
# installs and builds only {{projectName}} itself.
#
# The runtime PORT below matches `internal_port` in the sibling `fly.toml`.
#
# If you generated with `--framework next` (or another framework), `bun run start` and the `start`
# script are already wired — deploy as-is. If you generated the bare library base, point CMD at your
# actual entrypoint (and add a `start` script to package.json) before deploying.
FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61
WORKDIR /app

COPY . .
RUN bun install --frozen-lockfile
RUN bun run build

ENV NODE_ENV=production
ENV PORT=8080
USER bun
EXPOSE 8080
CMD ["bun", "run", "start"]
