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

Valores por omisión: proyecto `crp-dev-dig-superapp`, región `us-east4` (donde ya corre Cloud Run del
equipo), registro de imágenes `superapp-api` (ya existe), canal `#team-mobile` (`C0BSSNZSAR1`) y URL
del servicio `https://agentes-servicio-393935496247.us-east4.run.app`.

1. **Administrador del proyecto de los agentes:** `DUENO=<correo de quien despliega> nube/admin-gcp.sh proyecto`.
   Crea la cuenta de servicio `agentes-superapp` con sus roles, el bucket de estado, y da a quien
   despliega `roles/run.admin` y permiso de usar esa cuenta de servicio.
2. **Administrador del proyecto de la cuota de Claude:** `nube/admin-gcp.sh vertex` (un solo rol:
   `roles/aiplatform.user` para la cuenta de servicio en `crp-dev-apigee-integrador`).
3. **Token de GitHub** *fine-grained* con acceso solo a `monitor-SuperApp`, `sw-crp-super-app-android`
   y `sw-crp-super-app-ios`, lectura y escritura en **Contents** y **Pull requests**. Las revisiones y
   los PR salen a nombre de su dueño; GitHub no deja aprobar un PR propio, así que en esos el
   Revisor comenta.
4. **Apps de Slack**, una por manifiesto de `slack/`, **sin** el bloque `event_subscriptions` (Slack
   verifica la URL al guardarla y el servicio todavía no existe). Instálalas e invítalas al canal.
5. **Secretos y webhooks de GitHub:** `nube/crear-secretos.sh`. Pide cada token sin mostrarlo,
   genera `WEBHOOK_KEY` y `GITHUB_WEBHOOK_SECRET`, y con `gh` crea los webhooks de *Pull requests*
   de las dos apps hacia `…/github`.
6. **Desplegar:** `nube/desplegar.sh`. Revisa que existan la cuenta de servicio, el bucket y los
   secretos; construye las imágenes en Cloud Build, despliega el servicio y los dos trabajos y
   programa el monitor cada hora. Para un cambio de código, se vuelve a correr.
7. **Conectar los bots:** en el Revisor, el Corrector y Pruebas, **App Manifest** → pegar el
   manifiesto completo de `slack/` (ya trae la URL de eventos) → **Save Changes**.
8. **Comprobar:** `curl …/salud` y `gcloud run jobs execute agentes-ligero --region us-east4 --wait`.
   La primera corrida del monitor solo registra contadores. Luego `@Revisor de PRs revisa este PR`
   en el hilo de un PR.

## Probar en local

```bash
npm test                                   # incluye test/nube.test.js
node nube/estado.js guardar prueba package.json && node nube/estado.js leer prueba /tmp/x.json
docker build --target servicio -t agentes-servicio .
```

Sin `ESTADO_BUCKET`, el estado va a `.nube-estado/`. Un trabajo se puede correr en local con sus
variables y `PAYLOAD` (JSON en base64): `node nube/trabajo.js revisor`.
