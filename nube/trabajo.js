/**
 * Lo que corre cada Cloud Run Job. Reemplaza a las automatizaciones de Cursor:
 *
 *   node nube/trabajo.js monitor     cada hora (Cloud Scheduler); solo comandos, sin modelo
 *   node nube/trabajo.js pr-nuevo    GitHub, al abrir un PR; sin modelo
 *   node nube/trabajo.js pruebas     GitHub o @Pruebas de PRs; Gradle, sin modelo
 *   node nube/trabajo.js analista    webhook del monitor; Claude
 *   node nube/trabajo.js revisor     webhook; Claude
 *   node nube/trabajo.js corrector   webhook; Claude
 *
 * El payload llega en `PAYLOAD` (JSON en base64), lo pone el servicio al lanzar el trabajo.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson } from "../src/files.js";
import { slackClient } from "../src/slack.js";
import { argumentosClaude, mensajeClaude, AGENTES } from "./claude.js";
import { completarEntorno } from "./entorno.js";
import { archivoAEstado, estadoAArchivo } from "./estado.js";

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = readJson(join(RAIZ, "config/apps.json"));

/** El texto sin el token de GitHub, que va en la configuración de git. */
export function ocultarSecretos(texto, env = process.env) {
  const token = env.GITHUB_TOKEN?.trim();
  return token ? texto.split(token).join("***") : texto;
}

/** Corre un comando y regresa si terminó bien; la salida va directo a los logs del trabajo. */
export function correr(comando, args, { entrada, cwd = RAIZ, ejecutar = spawnSync } = {}) {
  console.log(ocultarSecretos(`$ ${comando} ${args.filter((a) => a.length < 200).join(" ")}`));
  const r = ejecutar(comando, args, {
    cwd,
    stdio: [entrada === undefined ? "ignore" : "pipe", "inherit", "inherit"],
    input: entrada,
    env: process.env,
  });
  if (r.error) console.error(r.error.message);
  return r.status === 0;
}

const npm = (script, ...args) => correr("npm", ["run", "--silent", script, ...(args.length ? ["--", ...args] : [])]);

function leerPayload() {
  if (!process.env.PAYLOAD) return null;
  return JSON.parse(Buffer.from(process.env.PAYLOAD, "base64").toString("utf8"));
}

function escribir(ruta, datos) {
  mkdirSync(dirname(join(RAIZ, ruta)), { recursive: true });
  writeFileSync(join(RAIZ, ruta), typeof datos === "string" ? datos : JSON.stringify(datos, null, 2));
}

function limpiar(carpeta) {
  rmSync(join(RAIZ, carpeta), { recursive: true, force: true });
}

/** git y gh con el token de GitHub, y la identidad de los commits del Corrector. */
function prepararGit() {
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) {
    correr("git", ["config", "--global", `url.https://x-access-token:${token}@github.com/.insteadOf`, "https://github.com/"]);
  }
  correr("git", ["config", "--global", "user.name", process.env.GIT_NOMBRE || "Corrector de fallas"]);
  correr("git", ["config", "--global", "user.email", process.env.GIT_CORREO || "agentes-superapp@users.noreply.github.com"]);
}

/** Clona los repos de las apps junto al monitor, como estaban en el environment de Cursor. */
function clonarApps() {
  const owner = process.env.REPOS_OWNER || "Aldrich-Liver";
  const destino = dirname(RAIZ);
  for (const repo of new Set(CONFIG.apps.map((a) => a.sourceRepo).filter(Boolean))) {
    const dir = join(destino, repo);
    if (existsSync(join(dir, ".git"))) correr("git", ["-C", dir, "fetch", "--quiet", "origin"]);
    else correr("git", ["clone", "--quiet", "--filter=blob:none", `https://github.com/${owner}/${repo}.git`, dir]);
  }
}

async function monitor() {
  await estadoAArchivo("crashlytics-monitor-state", join(RAIZ, ".monitor/state.json"));
  if (!npm("check")) throw new Error("npm run check falló: no se toca el estado");
  if (!npm("bugs")) throw new Error("npm run bugs falló: no se toca el estado");
  // Antes Cursor publicaba estos mensajes con Send to Slack; ahora los publica el bot del monitor.
  if (!npm("render", "--post-with-bot")) console.error("No se publicaron todos los mensajes; la siguiente revisión los vuelve a preparar.");
  if (!npm("notify")) console.error("npm run notify falló; se sigue.");
  await archivoAEstado("crashlytics-monitor-state", join(RAIZ, ".monitor/state.next.json"));
  if (!npm("review:scan")) console.error("npm run review:scan falló.");
  if (!npm("fix:scan")) console.error("npm run fix:scan falló.");
}

async function prNuevo(payload) {
  const url = payload?.pr?.url;
  if (!url) throw new Error("el payload no trae pr.url");
  limpiar(".prs");
  if (!npm("pr:opened", url)) throw new Error("npm run pr:opened falló");
  const datos = readJson(join(RAIZ, ".prs/opened.json"), {});
  if (datos.skipped) return;
  const mensajes = readJson(join(RAIZ, ".prs/messages.json"), []);
  if (mensajes.length) {
    const slack = slackClient();
    if (!slack) throw new Error("faltan SLACK_BOT_TOKEN o SLACK_CHANNEL");
    for (const texto of mensajes) await slack.post(texto, null, { topLevel: true });
  }
  if (datos.fixerActive) return;
  if (datos.thread_ts) npm("review:request", url, "--via", "github", "--thread", datos.thread_ts);
  else npm("review:request", url, "--via", "github", "--wait", "60");
}

async function pruebas(payload) {
  const url = payload?.pr?.url;
  if (!url) throw new Error("el payload no trae pr.url");
  limpiar(".tester");
  const corrio = npm("tests:run", url);
  // Con resultado (aun si falló o se detuvo) se publica; sin resultado no hubo nada que probar.
  if (!existsSync(join(RAIZ, ".tester/result.json"))) {
    if (!corrio) throw new Error("npm run tests:run falló sin resultado");
    return;
  }
  if (!npm("tests:reply")) throw new Error("npm run tests:reply falló");
  const comentario = join(RAIZ, ".tester/comment.md");
  // Sin comentario, la corrida quedó obsoleta: la del commit nuevo publicará su resultado.
  if (existsSync(comentario)) correr("gh", ["pr", "comment", url, "--body-file", comentario]);
}

const CARPETA = { analista: ".analyst", revisor: ".reviewer", corrector: ".fixer" };

async function conClaude(agente, payload) {
  if (!payload) throw new Error("el trabajo no trae PAYLOAD");
  const carpeta = CARPETA[agente];
  limpiar(carpeta);
  escribir(`${carpeta}/payload.json`, payload);
  if (agente === "analista") await estadoAArchivo("crashlytics-analyst-cache", join(RAIZ, ".analyst/cache.json"));
  const prompt = readFileSync(join(RAIZ, AGENTES[agente].prompt), "utf8");
  const ok = correr("claude", argumentosClaude(agente), { entrada: mensajeClaude(prompt, payload) });
  // Se guarda aunque alguna respuesta no se haya publicado, como pide el prompt del Analista.
  if (agente === "analista") await archivoAEstado("crashlytics-analyst-cache", join(RAIZ, ".analyst/cache.next.json"));
  if (!ok) throw new Error(`claude terminó con error en ${agente}`);
}

export async function ejecutar(trabajo, payload = leerPayload()) {
  completarEntorno();
  prepararGit();
  if (["analista", "revisor", "corrector", "pruebas"].includes(trabajo)) clonarApps();
  switch (trabajo) {
    case "monitor":
      return monitor();
    case "pr-nuevo":
      return prNuevo(payload);
    case "pruebas":
      return pruebas(payload);
    case "analista":
    case "revisor":
    case "corrector":
      return conClaude(trabajo, payload);
    default:
      throw new Error(`trabajo desconocido: ${trabajo}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const trabajo = process.argv[2];
  const inicio = Date.now();
  try {
    await ejecutar(trabajo);
    console.log(`Trabajo ${trabajo} terminado en ${Math.round((Date.now() - inicio) / 1000)} s.`);
  } catch (err) {
    console.error(`Trabajo ${trabajo} falló: ${err.message}`);
    process.exit(1);
  }
}
