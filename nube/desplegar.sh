#!/usr/bin/env bash
# Despliega los agentes de #team-mobile en Google Cloud (ver nube/DESPLIEGUE.md). Antes, un
# administrador corre nube/admin-gcp.sh y tú nube/crear-secretos.sh. Se puede repetir: lo que ya
# existe se actualiza; para un cambio de código basta con volver a correrlo.
set -euo pipefail

PROYECTO="${PROYECTO:-crp-dev-dig-superapp}"          # donde corren el servicio y los trabajos
PROYECTO_VERTEX="${PROYECTO_VERTEX:-crp-dev-apigee-integrador}"  # de donde se consume Claude
REGION="${REGION:-us-east4}"
SLACK_CHANNEL="${SLACK_CHANNEL:-C0BSSNZSAR1}"      # #team-mobile
REPOS_OWNER="${REPOS_OWNER:-Aldrich-Liver}"
SA_NOMBRE="agentes-superapp"
SA="$SA_NOMBRE@$PROYECTO.iam.gserviceaccount.com"
BUCKET="${BUCKET:-$PROYECTO-agentes-estado}"
REGISTRO="$REGION-docker.pkg.dev/$PROYECTO/${REPO_IMAGENES:-superapp-api}"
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
  if [ -n "${faltan[*]:-}" ]; then
    echo "Faltan estos secretos. Créalos con nube/crear-secretos.sh."
    printf '  %s\n' "${faltan[@]}"
    exit 1
  fi
  echo "Completos."
}

preparado() {
  paso "Lo que prepara el administrador (nube/admin-gcp.sh)"
  local ok=1
  g iam service-accounts describe "$SA" >/dev/null 2>&1 || { echo "  ✗ No existe la cuenta de servicio $SA"; ok=0; }
  gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 || { echo "  ✗ No existe el bucket gs://$BUCKET"; ok=0; }
  if [ $ok = 0 ]; then echo "Pide a un administrador que corra: DUENO=<tu correo> nube/admin-gcp.sh todo"; exit 1; fi
  echo "  ✓ cuenta de servicio y bucket"
}

imagenes() {
  paso "Construyendo imágenes en Cloud Build"
  local config
  config="$(mktemp)"
  cat >"$config" <<EOF
steps:
  - name: gcr.io/cloud-builders/docker
    args: [build, --target, servicio, -t, $REGISTRO/agentes-servicio:latest, .]
  - name: gcr.io/cloud-builders/docker
    args: [build, --target, trabajos, -t, $REGISTRO/agentes-trabajos:latest, .]
images: [$REGISTRO/agentes-servicio:latest, $REGISTRO/agentes-trabajos:latest]
timeout: 3600s
options: { machineType: E2_HIGHCPU_8 }
EOF
  g builds submit "$raiz" --config "$config" --region "$REGION"
  rm -f "$config"
}

desplegar() {
  local url comunes
  paso "Servicio $SERVICIO"
  g run deploy "$SERVICIO" --image "$REGISTRO/agentes-servicio:latest" --region "$REGION" \
    --service-account "$SA" --allow-unauthenticated --cpu 1 --memory 512Mi --min-instances 0 --max-instances 3 \
    --set-env-vars "GCP_PROYECTO=$PROYECTO,GCP_REGION=$REGION,JOB_LIGERO=$JOB_LIGERO,JOB_PESADO=$JOB_PESADO,SLACK_CHANNEL=$SLACK_CHANNEL" \
    --set-secrets "$(secretos_flag)"
  url="$(g run services describe "$SERVICIO" --region "$REGION" --format 'value(status.url)')"
  g run services update "$SERVICIO" --region "$REGION" --update-env-vars "SERVICIO_URL=$url" >/dev/null

  comunes="SERVICIO_URL=$url,SLACK_CHANNEL=$SLACK_CHANNEL,ESTADO_BUCKET=$BUCKET,REPOS_OWNER=$REPOS_OWNER"
  comunes+=",CLAUDE_CODE_USE_VERTEX=1,ANTHROPIC_VERTEX_PROJECT_ID=$PROYECTO_VERTEX,CLOUD_ML_REGION=global,DISABLE_AUTOUPDATER=1"

  paso "Trabajo $JOB_LIGERO (monitor, PR nuevo, analista, revisor)"
  g run jobs deploy "$JOB_LIGERO" --image "$REGISTRO/agentes-trabajos:latest" --region "$REGION" \
    --service-account "$SA" --cpu 2 --memory 4Gi --task-timeout 3600 --max-retries 0 \
    --args "nube/trabajo.js,monitor" --set-env-vars "$comunes" --set-secrets "$(secretos_flag)"

  paso "Trabajo $JOB_PESADO (pruebas de Android, corrector)"
  g run jobs deploy "$JOB_PESADO" --image "$REGISTRO/agentes-trabajos:latest" --region "$REGION" \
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

preparado
revisar_secretos
imagenes
desplegar
