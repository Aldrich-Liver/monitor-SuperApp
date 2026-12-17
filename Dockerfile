# Dos imágenes desde el mismo código:
#   --target servicio   el servicio de Cloud Run (recibe Slack y GitHub, lanza trabajos): solo Node.
#   --target trabajos   los Cloud Run Jobs: Node, git, gh, Claude Code, JDK 21 y SDK de Android.
# El código del monitor queda en /agent/repos/monitor-SuperApp, como en el environment de Cursor,
# y los repos de las apps se clonan junto a él al empezar cada trabajo.

FROM node:22-bookworm-slim AS servicio
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 10001 agente && mkdir -p /agent/repos && chown agente:agente /agent/repos
WORKDIR /agent/repos/monitor-SuperApp
COPY --chown=agente:agente . .
USER agente
ENV NODE_ENV=production
CMD ["node", "nube/servicio.js"]

FROM node:22-bookworm-slim AS trabajos
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git unzip gnupg \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
     > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

COPY --from=eclipse-temurin:21-jdk /opt/java/openjdk /opt/java/openjdk
ENV JAVA_HOME=/opt/java/openjdk \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk
ENV PATH=$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH

# Los mismos paquetes que herramientas/nube/instalar.sh del repo de Android.
RUN zip=$(curl -fsSL https://dl.google.com/android/repository/repository2-3.xml \
      | grep -o 'commandlinetools-linux-[0-9]*_latest\.zip' | sort -t- -k3 -n | tail -1) \
  && curl -fsSL "https://dl.google.com/android/repository/$zip" -o /tmp/clt.zip \
  && mkdir -p $ANDROID_HOME/cmdline-tools && unzip -q /tmp/clt.zip -d /tmp/clt \
  && mv /tmp/clt/cmdline-tools $ANDROID_HOME/cmdline-tools/latest && rm -rf /tmp/clt /tmp/clt.zip \
  && (yes | sdkmanager --licenses >/dev/null || true) \
  && sdkmanager "platform-tools" "platforms;android-37.0" "build-tools;36.0.0" >/dev/null

ENV DISABLE_AUTOUPDATER=1
RUN npm install -g @anthropic-ai/claude-code && npm cache clean --force

RUN useradd -m -u 10001 agente && mkdir -p /agent/repos && chown -R agente:agente /agent/repos $ANDROID_HOME
WORKDIR /agent/repos/monitor-SuperApp
COPY --chown=agente:agente . .
USER agente
ENTRYPOINT ["node"]
CMD ["nube/trabajo.js", "monitor"]
