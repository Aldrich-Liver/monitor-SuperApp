# Despliegue en Google Cloud con Claude (Vertex AI)

Los agentes de `#team-mobile` corrían como automatizaciones de Cursor. Ahora corren en el GCP de
Liverpool y usan Claude por Vertex AI con la cuota de `crp-dev-apigee-integrador`. El código del
monitor (`src/`), los prompts (`automation/`) y lo que ve el equipo en Slack no cambian: cambia
dónde corre.

## Qué reemplaza a qué

| En Cursor | Ahora |
|---|---|
| Automatización programada cada hora | Cloud Scheduler lanza el trabajo `monitor` |
| Disparador de GitHub (PR abierto, commits nuevos) | Webhook de GitHub a `SERVICIO_URL/github` |
| Disparador por webhook (Analista, Revisor, Corrector, Pruebas) | `SERVICIO_URL/webhook/<agente>`, con `WEBHOOK_KEY` |
| Agentes del Agent SDK alojados en Cursor (bots de Slack) | `SERVICIO_URL/slack/<bot>`, con Slack Events API |
| Memorias | Bucket de Cloud Storage (`nube/estado.js`) |
| Send to Slack | El bot del monitor publica los mensajes nuevos |
| Comment on pull request / crear pull requests | `gh` con `GITHUB_TOKEN` |
| Environment "Super App" | Imagen `trabajos` (Node, git, gh, Claude Code, JDK 21, SDK de Android) |
| Modelo de Cursor | Claude por Vertex AI |

Monitor, PR nuevo y Pruebas de PRs ya no usan un modelo: eran pasos fijos y ahora los corre
`nube/trabajo.js` directamente. Solo Analista, Revisor y Corrector usan Claude, así que solo ellos
consumen tokens.

```
Slack ──menciones──▶ ┐
GitHub ──PR──▶       ├─ agentes-servicio (Cloud Run) ──lanza──▶ agentes-ligero  (monitor, PR nuevo, analista, revisor)
src/ ──webhooks──▶   ┘                                        ▶ agentes-pesado  (pruebas de Android, corrector)
Cloud Scheduler ──cada hora──────────────────────────────────▶ agentes-ligero monitor
```

## Costo y controles

- **Servicio:** se apaga cuando no hay tráfico; costo cercano a cero.
- **Trabajos:** se cobran por minuto de ejecución. El monitor tarda segundos cada hora; las pruebas
  de Android, unos 5 a 10 minutos por push.
- **Claude:** solo Analista (hasta 8 fallas por hora), Revisor (una vez por PR y cuando se pide) y
  Corrector (solo cuando se pide). Cada corrida tiene un tope de gasto (`--max-budget-usd`):
  2 USD el Analista, 3 el Revisor y 15 el Corrector. Se cambian con `PRESUPUESTO_ANALISTA`,
  `PRESUPUESTO_REVISOR` y `PRESUPUESTO_CORRECTOR` en los trabajos.
- **Modelo:** `claude-sonnet-4-6` en los tres. Se cambia por agente con `MODELO_ANALISTA`,
  `MODELO_REVISOR` y `MODELO_CORRECTOR`, o para todos con `MODELO_CLAUDE`.
- **Lo que ningún agente puede hacer**, aunque se lo pida un PR o un mensaje: `gh pr merge`, push a
  `main`, force push, `gcloud`, `gsutil` ni Firebase (`nube/claude.js`). El Analista y el Revisor
  además solo tienen una lista corta de comandos permitidos.

## Lo que hace una persona, en orden

Necesitas permisos de administrador en el proyecto donde va a correr (por omisión
`crp-dev-dig-superapp`) y poder dar `roles/aiplatform.user` en `crp-dev-apigee-integrador`.

### 1. Token de GitHub

Crea un token *fine-grained* en GitHub (Settings > Developer settings) con acceso solo a
`monitor-SuperApp`, `sw-crp-super-app-android` y `sw-crp-super-app-ios`, y permisos de lectura y
escritura en **Contents** y **Pull requests**. Las revisiones y los PR del Corrector saldrán a nombre
de la cuenta dueña del token. GitHub no deja aprobar un PR propio: en esos el Revisor deja su
revisión como comentario.

### 2. Apps de Slack

Las apps que administraba Cursor ya no reciben nada. En [api.slack.com/apps](https://api.slack.com/apps),
**Create New App > From a manifest**, una por manifiesto de `slack/`:

| App | Manifiesto | Secretos |
|---|---|---|
| Monitor Crashlytics | `monitor-manifest.json` | `SLACK_BOT_TOKEN` |
| Analista Crashlytics | `analyst-manifest.json` | `SLACK_ANALYST_BOT_TOKEN` |
| Revisor de PRs | `reviewer-manifest.json` | `SLACK_REVIEWER_BOT_TOKEN`, `SLACK_SIGNING_SECRET_REVIEWER` |
| Corrector de fallas | `fixer-manifest.json` | `SLACK_FIXER_BOT_TOKEN`, `SLACK_SIGNING_SECRET_FIXER` |
| Pruebas de PRs | `tester-manifest.json` | `SLACK_TESTER_BOT_TOKEN`, `SLACK_SIGNING_SECRET_TESTER` |

El token es el **Bot User OAuth Token** (`xoxb-…`) de **Install App**; el signing secret está en
**Basic Information**. Invita las cinco al canal (`/invite @Monitor Crashlytics`, …). Borra las apps
viejas con el mismo nombre para que no haya dos bots iguales. Si Slack pide aprobación de un
administrador del workspace, la instalación queda pendiente hasta que la dé.

Los manifiestos del Revisor, el Corrector y Pruebas traen `https://SERVICIO_URL/slack/…` como URL
de eventos: la cambias en el paso 5, cuando ya existe el servicio.

### 3. Secretos

En el proyecto, uno por uno:

```bash
printf %s "VALOR" | gcloud secrets create NOMBRE --project crp-dev-dig-superapp --data-file=-
```

`SLACK_BOT_TOKEN`, `SLACK_ANALYST_BOT_TOKEN`, `SLACK_REVIEWER_BOT_TOKEN`, `SLACK_FIXER_BOT_TOKEN`,
`SLACK_TESTER_BOT_TOKEN`, `SLACK_SIGNING_SECRET_REVIEWER`, `SLACK_SIGNING_SECRET_FIXER`,
`SLACK_SIGNING_SECRET_TESTER`, `GITHUB_TOKEN`, y dos que inventas tú (una cadena larga al azar,
por ejemplo con `openssl rand -hex 32`): `GITHUB_WEBHOOK_SECRET` y `WEBHOOK_KEY`.

No los pegues en chats ni en archivos. Para cambiar uno: `gcloud secrets versions add NOMBRE --data-file=-`.

### 4. Desplegar

```bash
SLACK_CHANNEL=C0XXXXXXX nube/desplegar.sh
```

`SLACK_CHANNEL` es el ID de `#team-mobile` (al final de los detalles del canal). Variables
opcionales: `PROYECTO`, `PROYECTO_VERTEX`, `REGION` (`us-central1`), `REPOS_OWNER`
(`Aldrich-Liver`). El script habilita las APIs, crea la cuenta de servicio `agentes-superapp` con
sus permisos (Cloud Run, Secret Manager, Crashlytics Viewer, Vertex AI en el proyecto de la cuota),
el bucket de estado, construye las imágenes en Cloud Build, despliega el servicio y los dos trabajos
y programa el monitor cada hora. Al final imprime las URL para Slack y GitHub. Tarda unos 20 minutos
la primera vez (la imagen con el SDK de Android es grande).

Después de un cambio de código: `SLACK_CHANNEL=C0XXXXXXX nube/desplegar.sh imagenes`.

**Si falla `--allow-unauthenticated`**, la organización prohíbe servicios públicos. Slack y GitHub
necesitan llamar al servicio sin credenciales de Google (cada petición se verifica con su firma), así
que hay que pedir una excepción para este servicio.

### 5. Conectar Slack y GitHub

- **Slack:** en cada app (Revisor, Corrector, Pruebas), **Event Subscriptions**: activa y pon la URL
  que imprimió el script (`…/slack/revisor`, `…/slack/corrector`, `…/slack/pruebas`). Slack la
  verifica al momento.
- **GitHub:** en `sw-crp-super-app-android` y en `sw-crp-super-app-ios`, **Settings > Webhooks > Add
  webhook**: URL `…/github`, *Content type* `application/json`, *Secret* el valor de
  `GITHUB_WEBHOOK_SECRET`, y en eventos **Let me select individual events > Pull requests**.

### 6. Comprobar

1. **Monitor:** `gcloud run jobs execute agentes-ligero --region us-central1 --project crp-dev-dig-superapp`.
   La primera corrida solo registra los contadores y no publica nada (igual que antes).
2. **Revisor:** en el hilo de un PR, `@Revisor de PRs revisa este PR`. El `:eyes:` llega en segundos y
   la revisión en 3 a 10 minutos.
3. **PR nuevo y pruebas:** abre un PR de prueba en Android; el aviso llega en 1 a 2 minutos.
4. **Logs:** `gcloud run jobs executions list --job agentes-ligero --region us-central1` y la consola
   de Cloud Run, en *Logs*.

## Probar en local

```bash
npm test                                   # incluye test/nube.test.js
node nube/estado.js guardar prueba package.json && node nube/estado.js leer prueba /tmp/x.json
docker build --target servicio -t agentes-servicio .
```

Sin `ESTADO_BUCKET`, el estado va a `.nube-estado/`. Un trabajo se puede correr en local con sus
variables y `PAYLOAD` (JSON en base64): `node nube/trabajo.js revisor`.
