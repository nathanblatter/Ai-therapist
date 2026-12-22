# AI Therapist — self-hosted Docker image
# Uses debian-slim (not alpine) so the bcrypt native module resolves a prebuilt binary.
FROM node:24-bookworm-slim

WORKDIR /app

# Install ALL dependencies. The server statically imports `vite` (a devDependency)
# at the top of src/server/index.ts, so devDeps must be present at runtime too.
# NODE_ENV is intentionally left unset here so `npm ci` does not prune devDeps;
# the `start` script sets NODE_ENV=production at runtime.
#
# npm's download cache (/root/.npm, about 112 MB) is removed in the same layer
# that creates it: nothing reads it again, and a later `RUN rm` would not make
# the image smaller. What is installed does not change.
COPY package.json package-lock.json ./
RUN npm ci && npm cache clean --force

# Copy source and build the client + SSR bundles into dist/
COPY . .
RUN npm run build

EXPOSE 3067

CMD ["npm", "start"]
