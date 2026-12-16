ARG NEANDER_RUNTIME_BASE=alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
FROM node:26.14.0-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f AS build
WORKDIR /app
RUN npm install -g pnpm@11.18.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

FROM ${NEANDER_RUNTIME_BASE}
WORKDIR /app
RUN apk upgrade --no-cache \
    && apk add --no-cache ca-certificates libstdc++ libatomic libcrypto3 libssl3 libjpeg-turbo-utils \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
COPY --from=build /usr/local/bin/node /usr/local/bin/node
ENV NODE_ENV=production PORT=8080 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
COPY .neander/entrypoint.sh /entrypoint.sh
USER node
# Exercise the traced native decoder in the final image.
RUN node --input-type=module -e '\
  import sharp from "sharp"; \
  const pixel = sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } }); \
  const webp = await pixel.clone().webp().toBuffer(); \
  await sharp(webp, { failOn: "warning" }).resize(1, 1).raw().toBuffer();' \
    && node --input-type=module -e 'import sharp from "sharp"; process.stdout.write(await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } }).jpeg().toBuffer());' > /tmp/daymark-photo.jpg \
    && djpeg -strict -scale 1/8 -maxmemory 128m -outfile /dev/null /tmp/daymark-photo.jpg \
    && rm /tmp/daymark-photo.jpg \
    && node -e 'process.stdout.write(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64"))' > /tmp/daymark-photo.png \
    && node .neander/profile-photo-png.mjs < /tmp/daymark-photo.png \
    && rm /tmp/daymark-photo.png
EXPOSE 8080
ENTRYPOINT ["sh", "/entrypoint.sh"]
CMD ["node", "server.js"]
