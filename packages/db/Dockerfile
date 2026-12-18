FROM node:22-alpine AS base
WORKDIR /app

# Same deps-install pattern as apps/api/Dockerfile and apps/worker/Dockerfile
# (see those files) -- node-pg-migrate/pg are real dependencies of
# @devlaunch/db, installed here via the normal workspace install, never a
# separate ad-hoc `npm install -g node-pg-migrate`.
COPY package.json package-lock.json* pnpm-lock.yaml* ./
COPY packages/db/package.json ./packages/db/package.json
RUN npm install --workspaces --include-workspace-root

COPY packages/db ./packages/db
WORKDIR /app/packages/db

# One-shot: applies every migration newer than what's recorded in the
# target database's own `pgmigrations` table, then exits 0. Never loops,
# never restarts (see this service's `restart: "no"` in docker-compose.yml)
# -- a second `docker compose up` with nothing new to apply is a fast
# no-op, not a re-run of anything already applied.
CMD ["npm", "run", "migrate:up"]
