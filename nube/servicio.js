/**
 * El servicio de Cloud Run que reemplaza a los disparadores de Cursor y a los bots alojados en
 * Cursor. No corre ningún modelo: recibe el aviso y lanza el Cloud Run Job que hace el trabajo.
 *
 *   POST /slack/<revisor|corrector|pruebas>   menciones a los bots (Slack Events API)
 *   POST /github                              PR abiertos y commits nuevos (webhook de GitHub)
 *   POST /webhook/<analista|revisor|corrector|pruebas>   lo que antes eran los webhooks de Cursor
 *   GET  /salud
 */
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { readJson } from "../src/files.js";
import { onFixerMention, onReviewerMention, onTesterMention } from "../src/mentions.js";
import { completarEntorno } from "./entorno.js";
import { lanzarJob } from "./gcp.js";
import {
  AGENTES_WEBHOOK,
  BOTS,
  firmaGithubValida,
  firmaSlackValida,
  jobDe,
  llaveValida,
  mencionDeSlack,
  trabajosDeGithub,
} from "./rutas.js";

const CONFIG = fileURLToPath(new URL("../config/apps.json", import.meta.url));
const MAX_CUERPO = 5 * 1024 * 1024;

const HANDLERS = { revisor: onReviewerMention, corrector: onFixerMention, pruebas: onTesterMention };
const PREFIJO = { revisor: "REVIEWER", corrector: "FIXER", pruebas: "TESTER" };

/** Lanza `trabajo` con su payload; el trabajo lo lee de `PAYLOAD` (JSON en base64). */
export async function lanzarTrabajo(trabajo, payload, { lanzar = lanzarJob } = {}) {
  const env = payload ? { PAYLOAD: Buffer.from(JSON.stringify(payload)).toString("base64") } : {};
  return lanzar(jobDe(trabajo), { args: ["nube/trabajo.js", trabajo], env });
}

function leerCuerpo(req) {
  return new Promise((resolve, reject) => {
    const partes = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_CUERPO) reject(new Error("cuerpo demasiado grande"));
      else partes.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(partes).toString("utf8")));
    req.on("error", reject);
  });
}

function responder(res, estado, cuerpo = "") {
  const texto = typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo);
  res.writeHead(estado, { "Content-Type": typeof cuerpo === "string" ? "text/plain; charset=utf-8" : "application/json" });
  res.end(texto);
}

/** Menciones ya atendidas, por si Slack entrega el mismo evento dos veces a esta instancia. */
const vistas = new Map();
function yaVista(clave) {
  const ahora = Date.now();
  for (const [k, exp] of vistas) if (exp < ahora) vistas.delete(k);
  if (vistas.has(clave)) return true;
  vistas.set(clave, ahora + 24 * 3600 * 1000);
  return false;
}

export function crearServicio({ env = process.env, lanzar = lanzarJob, handlers = HANDLERS, config = () => readJson(CONFIG) } = {}) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const [, raiz, nombre] = url.pathname.split("/");

      if (req.method === "GET" && raiz === "salud") return responder(res, 200, "ok");
      if (req.method !== "POST") return responder(res, 405, "solo POST");
      const cuerpo = await leerCuerpo(req);

      if (raiz === "slack" && BOTS.includes(nombre)) {
        const secreto = env[`SLACK_SIGNING_SECRET_${PREFIJO[nombre]}`];
        const ok = firmaSlackValida({
          secreto,
          timestamp: req.headers["x-slack-request-timestamp"],
          firma: req.headers["x-slack-signature"],
          cuerpo,
        });
        if (!ok) return responder(res, 401, "firma inválida");
        const datos = JSON.parse(cuerpo);
        if (datos.type === "url_verification") return responder(res, 200, { challenge: datos.challenge });
        // Slack reintenta si no contestamos en 3 s; el primer intento ya lo está atendiendo.
        if (req.headers["x-slack-retry-num"]) return responder(res, 200, "reintento ignorado");
        const mencion = mencionDeSlack(datos);
        if (!mencion || yaVista(`${nombre}:${mencion.channel}:${mencion.ts}`)) return responder(res, 200, "ok");
        const token = env[`SLACK_${PREFIJO[nombre]}_BOT_TOKEN`];
        if (!token) {
          console.error(`Falta SLACK_${PREFIJO[nombre]}_BOT_TOKEN.`);
          return responder(res, 200, "ok");
        }
        try {
          const out = await handlers[nombre]({ config: config(), mention: mencion, token });
          console.log(`[${nombre}] ${mencion.channel} ${mencion.ts}: ${out.requested} petición(es) activada(s)`);
        } catch (err) {
          console.error(`[${nombre}] ${mencion.channel} ${mencion.ts}: ${err.message}`);
        }
        return responder(res, 200, "ok");
      }

      if (raiz === "github" && !nombre) {
        const ok = firmaGithubValida({ secreto: env.GITHUB_WEBHOOK_SECRET, firma: req.headers["x-hub-signature-256"], cuerpo });
        if (!ok) return responder(res, 401, "firma inválida");
        const evento = req.headers["x-github-event"];
        if (evento === "ping") return responder(res, 200, "pong");
        const trabajos = trabajosDeGithub(evento, JSON.parse(cuerpo), config());
        const lanzados = [];
        for (const t of trabajos) {
          await lanzarTrabajo(t.trabajo, t.payload, { lanzar });
          lanzados.push(t.trabajo);
          console.log(`[github] ${t.payload.pr.url}: ${t.trabajo}`);
        }
        return responder(res, 200, { lanzados });
      }

      if (raiz === "webhook" && AGENTES_WEBHOOK.includes(nombre)) {
        if (!llaveValida(req.headers.authorization, env.WEBHOOK_KEY)) return responder(res, 401, "llave inválida");
        const payload = JSON.parse(cuerpo);
        const ejecucion = await lanzarTrabajo(nombre, payload, { lanzar });
        console.log(`[webhook] ${nombre}: ${payload.source ?? "sin source"}`);
        return responder(res, 200, { ejecucion });
      }

      return responder(res, 404, "no existe");
    } catch (err) {
      console.error(`${req.method} ${req.url}: ${err.message}`);
      return responder(res, 500, "error");
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  completarEntorno();
  const puerto = Number(process.env.PORT || 8080);
  crearServicio().listen(puerto, () => console.log(`Servicio de agentes en el puerto ${puerto}`));
}
