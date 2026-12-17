#!/usr/bin/env bash
# Lo que tiene que correr una persona con permisos de administrador, una sola vez, antes de que el
# dueño de los agentes despliegue con nube/desplegar.sh. Son dos partes, porque cada proyecto
# puede tener un administrador distinto:
#
#   nube/admin-gcp.sh proyecto   en el proyecto donde corren los agentes (crp-dev-dig-superapp)
#   nube/admin-gcp.sh vertex     en el proyecto de la cuota de Claude (crp-dev-apigee-integrador)
#
# Variables: DUENO (correo de quien despliega), PROYECTO, PROYECTO_VERTEX, REGION.
set -euo pipefail

PROYECTO="${PROYECTO:-crp-dev-dig-superapp}"
PROYECTO_VERTEX="${PROYECTO_VERTEX:-crp-dev-apigee-integrador}"
REGION="${REGION:-us-east4}"
DUENO="${DUENO:?Define DUENO con el correo de quien despliega los agentes}"
SA_NOMBRE="agentes-superapp"
SA="$SA_NOMBRE@$PROYECTO.iam.gserviceaccount.com"
BUCKET="${BUCKET:-$PROYECTO-agentes-estado}"

rol() { gcloud projects add-iam-policy-binding "$1" --member "$2" --role "$3" --condition None --quiet >/dev/null && echo "  $3 → $2"; }

proyecto() {
  echo "== $PROYECTO: cuenta de servicio de los agentes"
  gcloud iam service-accounts describe "$SA" --project "$PROYECTO" >/dev/null 2>&1 \
    || gcloud iam service-accounts create "$SA_NOMBRE" --project "$PROYECTO" --display-name "Agentes de #team-mobile"
  # Lanzar los Cloud Run Jobs con argumentos, leer sus secretos, leer Crashlytics y escribir logs.
  for r in roles/run.developer roles/secretmanager.secretAccessor roles/firebasecrashlytics.viewer roles/logging.logWriter; do
    rol "$PROYECTO" "serviceAccount:$SA" "$r"
  done
  gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROYECTO" \
    --member "serviceAccount:$SA" --role roles/iam.serviceAccountUser --quiet >/dev/null

  echo "== $PROYECTO: bucket de estado gs://$BUCKET"
  gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 \
    || gcloud storage buckets create "gs://$BUCKET" --project "$PROYECTO" --location "$REGION" --uniform-bucket-level-access
  gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$SA" --role roles/storage.objectAdmin --quiet >/dev/null

  echo "== $PROYECTO: permisos de $DUENO para desplegar"
  # Crear el servicio público y los trabajos, y desplegarlos con la cuenta de servicio de los agentes.
  rol "$PROYECTO" "user:$DUENO" roles/run.admin
  gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROYECTO" \
    --member "user:$DUENO" --role roles/iam.serviceAccountUser --quiet >/dev/null && echo "  roles/iam.serviceAccountUser en $SA → user:$DUENO"
  echo "Listo en $PROYECTO."
}

vertex() {
  echo "== $PROYECTO_VERTEX: Claude por Vertex AI para la cuenta de servicio de los agentes"
  rol "$PROYECTO_VERTEX" "serviceAccount:$SA" roles/aiplatform.user
  echo "Listo en $PROYECTO_VERTEX."
}

case "${1:-}" in
  proyecto) proyecto ;;
  vertex) vertex ;;
  todo) proyecto; vertex ;;
  *) echo "Uso: DUENO=correo nube/admin-gcp.sh proyecto|vertex|todo"; exit 2 ;;
esac
