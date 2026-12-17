/**
 * Completa las variables que el código de `src/` sigue leyendo de la época de Cursor: los webhooks
 * de cada agente ahora son rutas del servicio (`SERVICIO_URL/webhook/<agente>`) con una sola llave
 * (`WEBHOOK_KEY`). Una variable ya definida no se toca.
 */
const WEBHOOKS = { ANALYST: "analista", REVIEWER: "revisor", FIXER: "corrector", TESTER: "pruebas" };

export function completarEntorno(env = process.env) {
  const base = env.SERVICIO_URL?.replace(/\/+$/, "");
  for (const [prefijo, agente] of Object.entries(WEBHOOKS)) {
    if (base && !env[`${prefijo}_WEBHOOK_URL`]) env[`${prefijo}_WEBHOOK_URL`] = `${base}/webhook/${agente}`;
    if (env.WEBHOOK_KEY && !env[`${prefijo}_WEBHOOK_KEY`]) env[`${prefijo}_WEBHOOK_KEY`] = env.WEBHOOK_KEY;
  }
  // gh y git usan el mismo token de GitHub.
  if (env.GITHUB_TOKEN && !env.GH_TOKEN) env.GH_TOKEN = env.GITHUB_TOKEN;
  return env;
}
