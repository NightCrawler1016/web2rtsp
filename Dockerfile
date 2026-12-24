FROM bluenviron/mediamtx:1.23.0@sha256:f4834aaaae8fc4ddd120c19e2355d970a3d261202a9050c4fa69e56c55ef8b4a AS mediamtx

FROM node:26-trixie-slim AS node
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM debian:trixie-slim

# Intel's non-free driver is needed because the free one cannot encode H.264 on
# many Intel chips. Its counterpart for older chips is the i965 driver. Neither
# exists for ARM computers such as the Raspberry Pi.
# Left out to keep the image small: Perl, which only Xvnc's start script uses,
# lists of country names, and a library for people who write graphics drivers.
RUN sed -i 's/^Components: main$/Components: main non-free/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium tigervnc-standalone-server matchbox-window-manager pulseaudio pulseaudio-utils ffmpeg mesa-va-drivers \
      $([ "$(dpkg --print-architecture)" != amd64 ] || echo intel-media-va-driver-non-free i965-va-driver-shaders) \
      fonts-liberation fonts-noto-core fonts-droid-fallback fonts-noto-color-emoji \
      iproute2 iputils-ping tini ca-certificates \
 && dpkg --purge --force-depends perl perl-modules-5.40 libperl5.40 iso-codes \
 && rm -rf /var/lib/apt/lists/* /usr/lib/chromium/libVkLayer_khronos_validation.so

COPY --from=mediamtx /mediamtx /usr/local/bin/mediamtx
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# Whoever passes these on has to pass on their licenses too. Debian's packages bring their own.
COPY --from=mediamtx /LICENSE /usr/share/doc/mediamtx/LICENSE
COPY --from=node /usr/local/LICENSE /usr/share/doc/nodejs/LICENSE

WORKDIR /app
ENV NODE_ENV=production
COPY --from=node /app ./
# What recorders see while a stream restarts: see pathConfig in server/mediamtx.js.
# One second long, because timestamps jump backwards at the switch with a longer clip.
RUN mkdir offline && for audio in off aac; do \
      ffmpeg -v error -f lavfi -i "color=0x0f1a21:s=1280x720:r=15,drawtext=text=Reconnecting:fontcolor=white:fontsize=40:x=(w-tw)/2:y=(h-th)/2" \
        -f lavfi -i anullsrc=r=16000:cl=mono -map 0 $([ $audio = aac ] && echo "-map 1 -c:a aac") -t 1 \
        -c:v libx264 -profile:v main -pix_fmt yuv420p -bf 0 -g 15 -x264-params sliced-threads=0 offline/$audio.mp4 || exit 1; \
    done
COPY LICENSE ./
COPY docker/chromium-policy.json /etc/chromium/policies/managed/web2rtsp.json
COPY docker/entrypoint.sh /entrypoint.sh
COPY server/ ./server/
COPY public/ ./public/
RUN chmod +x /entrypoint.sh server/chromium.sh

ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
VOLUME /config
# Web page, RTSP (TCP), and one ONVIF port per stream
EXPOSE 8080 8554 8101-8120
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/entrypoint.sh"]
