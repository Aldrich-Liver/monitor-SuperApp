/**
 * Decisiones del servicio, sin red: verificar firmas de Slack y GitHub, y qué trabajo lanzar.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Los trabajos y el Cloud Run Job donde corre cada uno: el pesado tiene JDK, SDK de Android y más memoria. */
export const TRABAJOS = {
  monitor: "ligero",
  "pr-nuevo": "ligero",
  analista: "ligero",
  revisor: "ligero",
  pruebas: "pesado",
  corrector: "pesado",
};

/** Los agentes que se pueden activar por webhook (`/webhook/<agente>`), como antes en Cursor. */
export const AGENTES_WEBHOOK = ["analista", "revisor", "corrector", "pruebas"];

/** Los bots de Slack que reciben menciones (`/slack/<bot>`). */
export const BOTS = ["revisor", "corrector", "pruebas"];

export function jobDe(trabajo, env = process.env) {
  const tipo = TRABAJOS[trabajo];
  if (!tipo) throw new Error(`trabajo desconocido: ${trabajo}`);
  return tipo === "pesado" ? env.JOB_PESADO || "agentes-pesado" : env.JOB_LIGERO || "agentes-ligero";
}

function iguales(a, b) {
  const x = Buffer.from(a ?? "");
  const y = Buffer.from(b ?? "");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Firma de Slack (`v0=…`) del cuerpo crudo; rechaza las de más de 5 minutos. */
export function firmaSlackValida({ secreto, timestamp, firma, cuerpo, ahora = Date.now() }) {
  if (!secreto || !timestamp || !firma) return false;
  if (Math.abs(ahora / 1000 - Number(timestamp)) > 300) return false;
  const esperada = `v0=${createHmac("sha256", secreto).update(`v0:${timestamp}:${cuerpo}`).digest("hex")}`;
  return iguales(esperada, firma);
}

/** Firma de GitHub (`X-Hub-Signature-256: sha256=…`) del cuerpo crudo. */
export function firmaGithubValida({ secreto, firma, cuerpo }) {
  if (!secreto || !firma) return false;
  return iguales(`sha256=${createHmac("sha256", secreto).update(cuerpo).digest("hex")}`, firma);
}

/** `Authorization: Bearer <llave>` de los webhooks internos. */
export function llaveValida(cabecera, llave) {
  if (!llave) return false;
  return iguales(cabecera ?? "", `Bearer ${llave}`);
}

/**
 * Qué trabajos lanza un evento de GitHub, como los disparadores de Cursor: PR nuevo al abrir un PR
 * (o marcarlo listo para revisión) en las apps, y Pruebas de PRs al abrirlo o subirle commits en
 * Android. Nunca con PRs de forks.
 */
export function trabajosDeGithub(evento, cuerpo, config) {
  if (evento !== "pull_request" || !cuerpo?.pull_request) return [];
  const pr = cuerpo.pull_request;
  const repo = cuerpo.repository?.name;
  const owner = cuerpo.repository?.owner?.login;
  const app = config.apps.find((a) => a.sourceRepo && a.sourceRepo.toLowerCase() === repo?.toLowerCase());
  if (!app || !owner) return [];
  if (pr.head?.repo?.full_name?.toLowerCase() !== cuerpo.repository.full_name?.toLowerCase()) return [];
  if (pr.state !== "open") return [];

  const datos = { url: pr.html_url, owner, repo, number: pr.number };
  const trabajos = [];
  const accion = cuerpo.action;
  if ((accion === "opened" && !pr.draft) || accion === "ready_for_review") {
    trabajos.push({ trabajo: "pr-nuevo", payload: { source: "github-pr-opened", pr: datos } });
  }
  if (/android/i.test(app.name) && ["opened", "synchronize", "reopened"].includes(accion)) {
    trabajos.push({ trabajo: "pruebas", payload: { source: "github-pr-pushed", pr: datos, app: app.name } });
  }
  return trabajos;
}

/** La mención de un evento `app_mention` de Slack, con la forma que esperan los handlers de `src/mentions.js`. */
export function mencionDeSlack(cuerpo) {
  const e = cuerpo?.event;
  if (cuerpo?.type !== "event_callback" || e?.type !== "app_mention") return null;
  if (e.bot_id || e.subtype === "bot_message") return null;
  return { channel: e.channel, ts: e.ts, threadTs: e.thread_ts || e.ts, user: e.user ?? null, text: e.text ?? "" };
}
