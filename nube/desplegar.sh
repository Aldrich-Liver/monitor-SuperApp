#!/usr/bin/env bash
# Despliega los agentes de #team-mobile en Google Cloud. Lo corre una persona con permisos en el
# proyecto (ver nube/DESPLIEGUE.md). Se puede repetir: lo que ya existe se actualiza.
#
#   nube/desplegar.sh            todo: permisos, imágenes, servicio, trabajos y programación
#   nube/desplegar.sh imagenes   solo vuelve a construir y desplegar (después de un cambio de código)
set -euo pipefail

PROYECTO="${PROYECTO:-crp-dev-dig-superapp}"          # donde corren el servicio y los trabajos
PROYECTO_VERTEX="${PROYECTO_VERTEX:-crp-dev-apigee-integrador}"  # de donde se consume Claude
REGION="${REGION:-us-central1}"
SLACK_CHANNEL="${SLACK_CHANNEL:?Define SLACK_CHANNEL con el ID (C…) de #team-mobile}"
REPOS_OWNER="${REPOS_OWNER:-Aldrich-Liver}"
SA_NOMBRE="agentes-superapp"
SA="$SA_NOMBRE@$PROYECTO.iam.gserviceaccount.com"
BUCKET="${BUCKET:-$PROYECTO-agentes-estado}"
REGISTRO="$REGION-docker.pkg.dev/$PROYECTO/agentes"
SERVICIO="agentes-servicio"
JOB_LIGERO="agentes-ligero"
JOB_PESADO="agentes-pesado"
SECRETOS=(
  SLACK_BOT_TOKEN SLACK_ANALYST_BOT_TOKEN SLACK_REVIEWER_BOT_TOKEN SLACK_FIXER_BOT_TOKEN SLACK_TESTER_BOT_TOKEN
  SLACK_SIGNING_SECRET_REVIEWER SLACK_SIGNING_SECRET_FIXER SLACK_SIGNING_SECRET_TESTER
  GITHUB_TOKEN GITHUB_WEBHOOK_SECRET WEBHOOK_KEY
)

raiz="$(cd "$(dirname "$0")/.." && pwd)"
g() { gcloud --project "$PROYECTO" --quiet "$@"; }
paso() { printf '\n== %s\n' "$*"; }

secretos_flag() {
  local partes=()
  for s in "${SECRETOS[@]}"; do partes+=("$s=$s:latest"); done
  (IFS=,; echo "${partes[*]}")
}

revisar_secretos() {
  paso "Secretos en Secret Manager"
  local faltan=()
  for s in "${SECRETOS[@]}"; do g secrets describe "$s" >/dev/null 2>&1 || faltan+=("$s"); done
  if ((${#faltan[@]})); then
    echo "Faltan estos secretos. Créalos con: printf %s \"\$VALOR\" | gcloud secrets create NOMBRE --project $PROYECTO --data-file=-"
    printf '  %s\n' "${faltan[@]}"
    exit 1
  fi
  echo "Completos."
}

infraestructura() {
  paso "APIs"
  g services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
    secretmanager.googleapis.com cloudscheduler.googleapis.com storage.googleapis.com
  gcloud --project "$PROYECTO_VERTEX" --quiet services enable aiplatform.googleapis.com

  paso "Cuenta de servicio $SA"
  g iam service-accounts describe "$SA" >/dev/null 2>&1 \
    || g iam service-accounts create "$SA_NOMBRE" --display-name "Agentes de #team-mobile"
  for rol in roles/run.developer roles/secretmanager.secretAccessor roles/firebasecrashlytics.viewer roles/logging.logWriter; do
    g projects add-iam-policy-binding "$PROYECTO" --member "serviceAccount:$SA" --role "$rol" --condition None >/dev/null
  done
  # Lanzar un trabajo con otra cuenta (la suya misma) requiere actAs.
  g iam service-accounts add-iam-policy-binding "$SA" --member "serviceAccount:$SA" --role roles/iam.serviceAccountUser >/dev/null
  gcloud --project "$PROYECTO_VERTEX" --quiet projects add-iam-policy-binding "$PROYECTO_VERTEX" \
    --member "serviceAccount:$SA" --role roles/aiplatform.user --condition None >/dev/null

  paso "Bucket de estado gs://$BUCKET"
  gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 \
    || gcloud storage buckets create "gs://$BUCKET" --project "$PROYECTO" --location "$REGION" --uniform-bucket-level-access
  gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$SA" --role roles/storage.objectAdmin >/dev/null

  paso "Registro de imágenes"
  g artifacts repositories describe agentes --location "$REGION" >/dev/null 2>&1 \
    || g artifacts repositories create agentes --location "$REGION" --repository-format docker
}

imagenes() {
  paso "Construyendo imágenes en Cloud Build"
  local config
  config="$(mktemp)"
  cat >"$config" <<EOF
steps:
  - name: gcr.io/cloud-builders/docker
    args: [build, --target, servicio, -t, $REGISTRO/servicio:latest, .]
  - name: gcr.io/cloud-builders/docker
    args: [build, --target, trabajos, -t, $REGISTRO/trabajos:latest, .]
images: [$REGISTRO/servicio:latest, $REGISTRO/trabajos:latest]
timeout: 3600s
options: { machineType: E2_HIGHCPU_8 }
EOF
  g builds submit "$raiz" --config "$config" --region "$REGION"
  rm -f "$config"
}

desplegar() {
  local url comunes
  paso "Servicio $SERVICIO"
  g run deploy "$SERVICIO" --image "$REGISTRO/servicio:latest" --region "$REGION" \
    --service-account "$SA" --allow-unauthenticated --cpu 1 --memory 512Mi --min-instances 0 --max-instances 3 \
    --set-env-vars "GCP_PROYECTO=$PROYECTO,GCP_REGION=$REGION,JOB_LIGERO=$JOB_LIGERO,JOB_PESADO=$JOB_PESADO,SLACK_CHANNEL=$SLACK_CHANNEL" \
    --set-secrets "$(secretos_flag)"
  url="$(g run services describe "$SERVICIO" --region "$REGION" --format 'value(status.url)')"
  g run services update "$SERVICIO" --region "$REGION" --update-env-vars "SERVICIO_URL=$url" >/dev/null

  comunes="SERVICIO_URL=$url,SLACK_CHANNEL=$SLACK_CHANNEL,ESTADO_BUCKET=$BUCKET,REPOS_OWNER=$REPOS_OWNER"
  comunes+=",CLAUDE_CODE_USE_VERTEX=1,ANTHROPIC_VERTEX_PROJECT_ID=$PROYECTO_VERTEX,CLOUD_ML_REGION=global,DISABLE_AUTOUPDATER=1"

  paso "Trabajo $JOB_LIGERO (monitor, PR nuevo, analista, revisor)"
  g run jobs deploy "$JOB_LIGERO" --image "$REGISTRO/trabajos:latest" --region "$REGION" \
    --service-account "$SA" --cpu 2 --memory 4Gi --task-timeout 3600 --max-retries 0 \
    --args "nube/trabajo.js,monitor" --set-env-vars "$comunes" --set-secrets "$(secretos_flag)"

  paso "Trabajo $JOB_PESADO (pruebas de Android, corrector)"
  g run jobs deploy "$JOB_PESADO" --image "$REGISTRO/trabajos:latest" --region "$REGION" \
    --service-account "$SA" --cpu 8 --memory 16Gi --task-timeout 10800 --max-retries 0 \
    --args "nube/trabajo.js,pruebas" --set-env-vars "$comunes" --set-secrets "$(secretos_flag)"

  paso "Monitor cada hora (Cloud Scheduler)"
  local destino="https://run.googleapis.com/v2/projects/$PROYECTO/locations/$REGION/jobs/$JOB_LIGERO:run"
  local cuerpo='{"overrides":{"containerOverrides":[{"args":["nube/trabajo.js","monitor"]}]}}'
  local accion=create
  g scheduler jobs describe agentes-monitor --location "$REGION" >/dev/null 2>&1 && accion=update
  g scheduler jobs "$accion" http agentes-monitor --location "$REGION" --schedule "0 * * * *" \
    --time-zone "America/Mexico_City" --uri "$destino" --http-method POST \
    --headers "Content-Type=application/json" --message-body "$cuerpo" \
    --oauth-service-account-email "$SA"

  paso "Listo"
  echo "URL del servicio: $url"
  echo "  Slack (Event Subscriptions):  $url/slack/revisor · $url/slack/corrector · $url/slack/pruebas"
  echo "  GitHub (webhook de PRs):      $url/github"
}

case "${1:-todo}" in
  todo) revisar_secretos; infraestructura; imagenes; desplegar ;;
  imagenes) revisar_secretos; imagenes; desplegar ;;
  *) echo "Uso: nube/desplegar.sh [todo|imagenes]"; exit 2 ;;
esac
