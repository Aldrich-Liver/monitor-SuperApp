import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { argumentosClaude, mensajeClaude } from "../nube/claude.js";
import { completarEntorno } from "../nube/entorno.js";
import { cuerpoEjecucion, lanzarJob } from "../nube/gcp.js";
import { firmaGithubValida, firmaSlackValida, jobDe, llaveValida, mencionDeSlack, trabajosDeGithub } from "../nube/rutas.js";
import { crearServicio, lanzarTrabajo } from "../nube/servicio.js";

const config = {
  apps: [
    { name: "Super App Android", sourceRepo: "sw-crp-super-app-android" },
    { name: "Super App iOS", sourceRepo: "sw-crp-super-app-ios" },
    { name: "Contacto Logístico Android" },
  ],
};

const firmarSlack = (secreto, ts, cuerpo) => `v0=${createHmac("sha256", secreto).update(`v0:${ts}:${cuerpo}`).digest("hex")}`;
const firmarGithub = (secreto, cuerpo) => `sha256=${createHmac("sha256", secreto).update(cuerpo).digest("hex")}`;

function eventoPr({ action = "opened", repo = "sw-crp-super-app-android", draft = false, fork = false, state = "open" } = {}) {
  const full = `Aldrich-Liver/${repo}`;
  return {
    action,
    repository: { name: repo, full_name: full, owner: { login: "Aldrich-Liver" } },
    pull_request: {
      number: 14,
      html_url: `https://github.com/${full}/pull/14`,
      draft,
      state,
      head: { repo: { full_name: fork ? `otra/${repo}` : full } },
    },
  };
}

test("firma de Slack: válida, alterada y vieja", () => {
  const ahora = 1_800_000_000_000;
  const ts = String(ahora / 1000);
  const cuerpo = '{"type":"event_callback"}';
  const firma = firmarSlack("s3", ts, cuerpo);
  assert.equal(firmaSlackValida({ secreto: "s3", timestamp: ts, firma, cuerpo, ahora }), true);
  assert.equal(firmaSlackValida({ secreto: "s3", timestamp: ts, firma, cuerpo: cuerpo + " ", ahora }), false);
  assert.equal(firmaSlackValida({ secreto: "otro", timestamp: ts, firma, cuerpo, ahora }), false);
  assert.equal(firmaSlackValida({ secreto: "s3", timestamp: ts, firma, cuerpo, ahora: ahora + 6 * 60_000 }), false);
  assert.equal(firmaSlackValida({ secreto: undefined, timestamp: ts, firma, cuerpo, ahora }), false);
});

test("firma de GitHub y llave de webhook", () => {
  assert.equal(firmaGithubValida({ secreto: "g", firma: firmarGithub("g", "{}"), cuerpo: "{}" }), true);
  assert.equal(firmaGithubValida({ secreto: "g", firma: firmarGithub("g", "{}"), cuerpo: "{ }" }), false);
  assert.equal(firmaGithubValida({ secreto: "", firma: "sha256=x", cuerpo: "{}" }), false);
  assert.equal(llaveValida("Bearer abc", "abc"), true);
  assert.equal(llaveValida("Bearer abd", "abc"), false);
  assert.equal(llaveValida("Bearer ", ""), false);
});

test("GitHub: PR nuevo de Android lanza aviso y pruebas", () => {
  const trabajos = trabajosDeGithub("pull_request", eventoPr(), config);
  assert.deepEqual(trabajos.map((t) => t.trabajo), ["pr-nuevo", "pruebas"]);
  assert.equal(trabajos[0].payload.pr.url, "https://github.com/Aldrich-Liver/sw-crp-super-app-android/pull/14");
  assert.equal(trabajos[1].payload.app, "Super App Android");
});

test("GitHub: iOS solo avisa; commits nuevos solo prueban; borrador espera a estar listo", () => {
  assert.deepEqual(trabajosDeGithub("pull_request", eventoPr({ repo: "sw-crp-super-app-ios" }), config).map((t) => t.trabajo), ["pr-nuevo"]);
  assert.deepEqual(trabajosDeGithub("pull_request", eventoPr({ action: "synchronize" }), config).map((t) => t.trabajo), ["pruebas"]);
  assert.deepEqual(trabajosDeGithub("pull_request", eventoPr({ draft: true, repo: "sw-crp-super-app-ios" }), config), []);
  assert.deepEqual(
    trabajosDeGithub("pull_request", eventoPr({ action: "ready_for_review", repo: "sw-crp-super-app-ios" }), config).map((t) => t.trabajo),
    ["pr-nuevo"]
  );
});

test("GitHub: forks, PR cerrados, otros repos y otros eventos no lanzan nada", () => {
  assert.deepEqual(trabajosDeGithub("pull_request", eventoPr({ fork: true }), config), []);
  assert.deepEqual(trabajosDeGithub("pull_request", eventoPr({ action: "closed", state: "closed" }), config), []);
  assert.deepEqual(trabajosDeGithub("pull_request", eventoPr({ repo: "otro-repo" }), config), []);
  assert.deepEqual(trabajosDeGithub("push", eventoPr(), config), []);
});

test("mención de Slack: personas sí, bots no", () => {
  const evento = (e) => ({ type: "event_callback", event: { type: "app_mention", channel: "C1", ts: "2.0", text: "<@U9> revisa", user: "U1", ...e } });
  assert.deepEqual(mencionDeSlack(evento({})), { channel: "C1", ts: "2.0", threadTs: "2.0", user: "U1", text: "<@U9> revisa" });
  assert.equal(mencionDeSlack(evento({ thread_ts: "1.0" })).threadTs, "1.0");
  assert.equal(mencionDeSlack(evento({ bot_id: "B1" })), null);
  assert.equal(mencionDeSlack({ type: "url_verification" }), null);
});

test("cada trabajo va a su Cloud Run Job", () => {
  assert.equal(jobDe("monitor", {}), "agentes-ligero");
  assert.equal(jobDe("revisor", {}), "agentes-ligero");
  assert.equal(jobDe("corrector", {}), "agentes-pesado");
  assert.equal(jobDe("pruebas", { JOB_PESADO: "otro" }), "otro");
  assert.throws(() => jobDe("borrar-todo", {}), /desconocido/);
});

test("lanzar un trabajo pasa el payload en base64 y sus argumentos", async () => {
  let llamada;
  await lanzarTrabajo("revisor", { source: "pr-review-request", pr: { url: "u" } }, { lanzar: async (job, op) => (llamada = { job, op }) });
  assert.equal(llamada.job, "agentes-ligero");
  assert.deepEqual(llamada.op.args, ["nube/trabajo.js", "revisor"]);
  assert.deepEqual(JSON.parse(Buffer.from(llamada.op.env.PAYLOAD, "base64").toString()), { source: "pr-review-request", pr: { url: "u" } });
});

test("lanzarJob llama a la API de Cloud Run con el token de la cuenta de servicio", async () => {
  const llamadas = [];
  const fetchFn = async (url, opciones = {}) => {
    llamadas.push({ url, opciones });
    if (url.includes("metadata")) return { ok: true, json: async () => ({ access_token: "tok", expires_in: 3600 }) };
    return { ok: true, text: async () => JSON.stringify({ metadata: { name: "ejecucion-1" } }) };
  };
  const nombre = await lanzarJob("agentes-ligero", { args: ["a"], env: { X: 1 } }, { fetchFn, proyecto: "p", region: "r" });
  assert.equal(nombre, "ejecucion-1");
  const run = llamadas.at(-1);
  assert.equal(run.url, "https://run.googleapis.com/v2/projects/p/locations/r/jobs/agentes-ligero:run");
  assert.equal(run.opciones.headers.Authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(run.opciones.body), cuerpoEjecucion({ args: ["a"], env: { X: 1 } }));
  assert.deepEqual(JSON.parse(run.opciones.body).overrides.containerOverrides[0].env, [{ name: "X", value: "1" }]);
});

test("el entorno arma los webhooks de los agentes con la URL del servicio", () => {
  const env = completarEntorno({ SERVICIO_URL: "https://s.run.app/", WEBHOOK_KEY: "k", GITHUB_TOKEN: "g", FIXER_WEBHOOK_URL: "fijo" });
  assert.equal(env.REVIEWER_WEBHOOK_URL, "https://s.run.app/webhook/revisor");
  assert.equal(env.ANALYST_WEBHOOK_URL, "https://s.run.app/webhook/analista");
  assert.equal(env.TESTER_WEBHOOK_KEY, "k");
  assert.equal(env.FIXER_WEBHOOK_URL, "fijo");
  assert.equal(env.GH_TOKEN, "g");
});

test("Claude: revisor con permisos acotados, corrector sin preguntar, y nunca merge ni force push", () => {
  const revisor = argumentosClaude("revisor", { MODELO_REVISOR: "claude-opus-4-7" });
  assert.equal(revisor[revisor.indexOf("--model") + 1], "claude-opus-4-7");
  assert.ok(revisor.includes("--allowedTools"));
  assert.ok(!revisor.includes("--dangerously-skip-permissions"));
  assert.ok(revisor.includes("Bash(gh pr review *)"));

  const corrector = argumentosClaude("corrector", {});
  assert.equal(corrector[corrector.indexOf("--model") + 1], "claude-sonnet-4-6");
  assert.equal(corrector[corrector.indexOf("--max-budget-usd") + 1], "15");
  assert.ok(corrector.includes("--dangerously-skip-permissions"));
  for (const args of [revisor, corrector, argumentosClaude("analista", {})]) {
    assert.ok(args.includes("Bash(gh pr merge*)"));
    assert.ok(args.includes("Bash(git push --force*)"));
  }
  assert.throws(() => argumentosClaude("monitor"), /sin modelo/);
  assert.match(mensajeClaude("Prompt", { source: "x" }), /Prompt\n\nPayload del webhook:[\s\S]*"source": "x"/);
});

async function conServicio(opciones, fn) {
  const servidor = crearServicio(opciones).listen(0);
  await once(servidor, "listening");
  try {
    return await fn(`http://127.0.0.1:${servidor.address().port}`);
  } finally {
    servidor.close();
  }
}

test("servicio: webhook interno exige la llave y lanza el trabajo", async () => {
  const lanzados = [];
  const lanzar = async (job, op) => lanzados.push({ job, op }) && "ej";
  await conServicio({ env: { WEBHOOK_KEY: "k" }, lanzar, config: () => config }, async (base) => {
    const sinLlave = await fetch(`${base}/webhook/corrector`, { method: "POST", body: "{}" });
    assert.equal(sinLlave.status, 401);
    const ok = await fetch(`${base}/webhook/corrector`, { method: "POST", headers: { Authorization: "Bearer k" }, body: '{"source":"crash-fix-request"}' });
    assert.equal(ok.status, 200);
    const otro = await fetch(`${base}/webhook/monitor`, { method: "POST", headers: { Authorization: "Bearer k" }, body: "{}" });
    assert.equal(otro.status, 404);
  });
  assert.deepEqual(lanzados.map((l) => [l.job, l.op.args[1]]), [["agentes-pesado", "corrector"]]);
});

test("servicio: GitHub firmado lanza PR nuevo y pruebas", async () => {
  const lanzados = [];
  const lanzar = async (job, op) => lanzados.push(op.args[1]);
  const cuerpo = JSON.stringify(eventoPr());
  await conServicio({ env: { GITHUB_WEBHOOK_SECRET: "g" }, lanzar, config: () => config }, async (base) => {
    const malo = await fetch(`${base}/github`, { method: "POST", headers: { "x-github-event": "pull_request", "x-hub-signature-256": "sha256=0" }, body: cuerpo });
    assert.equal(malo.status, 401);
    const res = await fetch(`${base}/github`, {
      method: "POST",
      headers: { "x-github-event": "pull_request", "x-hub-signature-256": firmarGithub("g", cuerpo) },
      body: cuerpo,
    });
    assert.deepEqual(await res.json(), { lanzados: ["pr-nuevo", "pruebas"] });
  });
  assert.deepEqual(lanzados, ["pr-nuevo", "pruebas"]);
});

test("servicio: Slack verifica la URL, atiende la mención una vez e ignora reintentos", async () => {
  const atendidas = [];
  const handlers = { revisor: async ({ mention, token }) => (atendidas.push({ mention, token }), { requested: 1 }) };
  const env = { SLACK_SIGNING_SECRET_REVIEWER: "s", SLACK_REVIEWER_BOT_TOKEN: "xoxb" };
  const enviar = (base, datos, extra = {}) => {
    const cuerpo = JSON.stringify(datos);
    const ts = String(Math.floor(Date.now() / 1000));
    return fetch(`${base}/slack/revisor`, {
      method: "POST",
      headers: { "x-slack-request-timestamp": ts, "x-slack-signature": firmarSlack("s", ts, cuerpo), ...extra },
      body: cuerpo,
    });
  };
  const mencion = { type: "event_callback", event: { type: "app_mention", channel: "C1", ts: "5.5", user: "U1", text: "revisa" } };
  await conServicio({ env, handlers, config: () => config }, async (base) => {
    assert.deepEqual(await (await enviar(base, { type: "url_verification", challenge: "abc" })).json(), { challenge: "abc" });
    assert.equal((await enviar(base, mencion)).status, 200);
    assert.equal((await enviar(base, mencion)).status, 200);
    assert.equal((await enviar(base, mencion, { "x-slack-retry-num": "1" })).status, 200);
  });
  assert.equal(atendidas.length, 1);
  assert.equal(atendidas[0].token, "xoxb");
  assert.equal(atendidas[0].mention.threadTs, "5.5");
});

test("los logs de los trabajos no muestran el token de GitHub", async () => {
  const { ocultarSecretos } = await import("../nube/trabajo.js");
  const linea = "$ git config --global url.https://x-access-token:ghp_abc123@github.com/.insteadOf https://github.com/";
  assert.equal(ocultarSecretos(linea, { GITHUB_TOKEN: "ghp_abc123" }).includes("ghp_abc123"), false);
  assert.equal(ocultarSecretos("sin token", {}), "sin token");
});
