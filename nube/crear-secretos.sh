#!/usr/bin/env bash
# Crea (o actualiza) los secretos de los agentes en Secret Manager y los webhooks de GitHub de las
# dos apps. Pide cada valor sin mostrarlo en pantalla; los que no vienen de Slack ni de GitHub
# (llave interna y secreto del webhook de GitHub) los genera solo. Ningún valor queda en archivos
# ni en el historial del shell.
#
#   nube/crear-secretos.sh            pide todos
#   nube/crear-secretos.sh SLACK_FIXER_BOT_TOKEN   solo los que nombres
set -euo pipefail

PROYECTO="${PROYECTO:-crp-dev-dig-superapp}"
REGION="${REGION:-us-east4}"
REPOS_OWNER="${REPOS_OWNER:-Aldrich-Liver}"
REPOS_APPS=(sw-crp-super-app-android sw-crp-super-app-ios)
NUMERO="$(gcloud projects describe "$PROYECTO" --format 'value(projectNumber)')"
URL_SERVICIO="https://agentes-servicio-$NUMERO.$REGION.run.app"

ayuda() {
  case "$1" in
    SLACK_BOT_TOKEN) echo "Monitor Crashlytics > Install App > Bot User OAuth Token (xoxb-…)" ;;
    SLACK_ANALYST_BOT_TOKEN) echo "Analista Crashlytics > Install App > Bot User OAuth Token (xoxb-…)" ;;
    SLACK_REVIEWER_BOT_TOKEN) echo "Revisor de PRs > Install App > Bot User OAuth Token (xoxb-…)" ;;
    SLACK_FIXER_BOT_TOKEN) echo "Corrector de fallas > Install App > Bot User OAuth Token (xoxb-…)" ;;
    SLACK_TESTER_BOT_TOKEN) echo "Pruebas de PRs > Install App > Bot User OAuth Token (xoxb-…)" ;;
    SLACK_SIGNING_SECRET_REVIEWER) echo "Revisor de PRs > Basic Information > Signing Secret (Show)" ;;
    SLACK_SIGNING_SECRET_FIXER) echo "Corrector de fallas > Basic Information > Signing Secret (Show)" ;;
    SLACK_SIGNING_SECRET_TESTER) echo "Pruebas de PRs > Basic Information > Signing Secret (Show)" ;;
    GITHUB_TOKEN) echo "El token fine-grained de GitHub (github_pat_…)" ;;
    *) echo "valor" ;;
  esac
}
ORDEN=(SLACK_BOT_TOKEN SLACK_ANALYST_BOT_TOKEN SLACK_REVIEWER_BOT_TOKEN SLACK_FIXER_BOT_TOKEN SLACK_TESTER_BOT_TOKEN
  SLACK_SIGNING_SECRET_REVIEWER SLACK_SIGNING_SECRET_FIXER SLACK_SIGNING_SECRET_TESTER GITHUB_TOKEN)
GENERADOS=(WEBHOOK_KEY GITHUB_WEBHOOK_SECRET)

guardar() {
  local nombre="$1" valor="$2"
  if gcloud secrets describe "$nombre" --project "$PROYECTO" >/dev/null 2>&1; then
    printf %s "$valor" | gcloud secrets versions add "$nombre" --project "$PROYECTO" --data-file=- --quiet >/dev/null
    echo "  ✓ $nombre (versión nueva)"
  else
    printf %s "$valor" | gcloud secrets create "$nombre" --project "$PROYECTO" --replication-policy automatic --data-file=- --quiet >/dev/null
    echo "  ✓ $nombre (creado)"
  fi
}

existe() { gcloud secrets describe "$1" --project "$PROYECTO" >/dev/null 2>&1; }

webhooks_github() {
  local secreto="$1"
  for repo in "${REPOS_APPS[@]}"; do
    local id
    id="$(gh api "repos/$REPOS_OWNER/$repo/hooks" --jq ".[] | select(.config.url == \"$URL_SERVICIO/github\") | .id" 2>/dev/null || true)"
    local args=(-f "config[url]=$URL_SERVICIO/github" -f "config[content_type]=json" -f "config[secret]=$secreto" -f "events[]=pull_request" -F active=true)
    if [ -n "$id" ]; then
      gh api -X PATCH "repos/$REPOS_OWNER/$repo/hooks/$id" "${args[@]}" >/dev/null && echo "  ✓ webhook de $repo (actualizado)"
    else
      gh api -X POST "repos/$REPOS_OWNER/$repo/hooks" -f name=web "${args[@]}" >/dev/null && echo "  ✓ webhook de $repo (creado)"
    fi
  done
}

if [ $# -gt 0 ]; then pedir=("$@"); else pedir=("${ORDEN[@]}" "${GENERADOS[@]}"); fi

echo "Secretos en $PROYECTO. Pega cada valor y presiona Enter (no se ve en pantalla); Enter vacío lo salta."
for nombre in "${pedir[@]}"; do
  case " ${GENERADOS[*]} " in
    *" $nombre "*)
      if existe "$nombre" && [ $# -eq 0 ]; then echo "  = $nombre ya existe; no se regenera"; continue; fi
      valor="$(openssl rand -hex 32)"
      guardar "$nombre" "$valor"
      if [ "$nombre" = GITHUB_WEBHOOK_SECRET ]; then webhooks_github "$valor"; fi
      unset valor
      ;;
    *)
      echo
      echo "$nombre — $(ayuda "$nombre")"
      IFS= read -rs -p "  valor: " valor; echo
      if [ -z "$valor" ]; then echo "  - $nombre saltado"; continue; fi
      guardar "$nombre" "$valor"
      unset valor
      ;;
  esac
done

echo
faltan=()
for nombre in "${ORDEN[@]}" "${GENERADOS[@]}"; do existe "$nombre" || faltan+=("$nombre"); done
if [ -n "${faltan[*]:-}" ]; then echo "Faltan: ${faltan[*]}"; else echo "Todos los secretos están. Sigue con nube/desplegar.sh."; fi
