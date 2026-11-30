FROM golang:1.25 AS registry-tool
RUN CGO_ENABLED=0 go install github.com/google/go-containerregistry/cmd/crane@v0.20.3

FROM node:24-bookworm-slim AS backend
WORKDIR /app
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile
COPY --from=registry-tool /go/bin/crane /usr/local/bin/crane
COPY src ./src
COPY migrations ./migrations
USER node
CMD ["node", "src/index.ts"]
