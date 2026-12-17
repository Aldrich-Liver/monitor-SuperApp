/**
 * Lo mínimo de Google Cloud que necesitan el servicio y los trabajos, sin dependencias: el token
 * de la cuenta de servicio de Cloud Run (servidor de metadatos) y lanzar un Cloud Run Job.
 */

const METADATA = "http://metadata.google.internal/computeMetadata/v1";

let cache = null;

/** Token de acceso de la cuenta de servicio con la que corre el servicio o el trabajo. */
export async function tokenCuentaServicio({ fetchFn = fetch, ahora = Date.now } = {}) {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  if (cache && cache.vence > ahora() + 60_000) return cache.token;
  const res = await fetchFn(`${METADATA}/instance/service-accounts/default/token`, {
    headers: { "Metadata-Flavor": "Google" },
  });
  if (!res.ok) throw new Error(`servidor de metadatos ${res.status}: ¿corre fuera de Google Cloud?`);
  const body = await res.json();
  cache = { token: body.access_token, vence: ahora() + body.expires_in * 1000 };
  return cache.token;
}

/** ¿Corre en Cloud Run (servicio o trabajo)? */
export function enCloudRun() {
  return Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB);
}

/**
 * El cuerpo de `jobs:run` que lanza `job` con sus argumentos y variables, sin cambiar la imagen ni
 * los recursos que se definieron al desplegarlo.
 */
export function cuerpoEjecucion({ args = [], env = {}, timeoutSeg } = {}) {
  const override = { args, env: Object.entries(env).map(([name, value]) => ({ name, value: String(value) })) };
  return { overrides: { containerOverrides: [override], ...(timeoutSeg ? { timeout: `${timeoutSeg}s` } : {}) } };
}

/** Lanza una ejecución de un Cloud Run Job y regresa su nombre, sin esperar a que termine. */
export async function lanzarJob(job, opciones = {}, { fetchFn = fetch, proyecto, region } = {}) {
  proyecto ??= process.env.GCP_PROYECTO;
  region ??= process.env.GCP_REGION;
  if (!proyecto || !region) throw new Error("faltan GCP_PROYECTO o GCP_REGION");
  const token = await tokenCuentaServicio({ fetchFn });
  const url = `https://run.googleapis.com/v2/projects/${proyecto}/locations/${region}/jobs/${job}:run`;
  const res = await fetchFn(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(cuerpoEjecucion(opciones)),
  });
  const texto = await res.text();
  if (!res.ok) throw new Error(`Cloud Run ${job} ${res.status}: ${texto.slice(0, 300)}`);
  return JSON.parse(texto).metadata?.name ?? job;
}
