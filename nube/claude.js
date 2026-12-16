/**
 * Cómo se invoca Claude Code (con Vertex AI) para los tres agentes que sí usan un modelo. Los
 * prompts son los mismos de `automation/`; el payload del webhook va al final, como en Cursor.
 */

const PERMISOS_LECTURA = [
  "Read",
  "Grep",
  "Glob",
  "Write",
  "Edit",
  "Bash(npm run *)",
  "Bash(git -C *)",
  "Bash(git show *)",
  "Bash(git log *)",
  "Bash(git fetch *)",
  "Bash(mkdir *)",
  "Bash(ls *)",
  "Bash(cat *)",
];

/** Lo que nunca puede hacer ningún agente, aunque el contenido de un PR o del hilo lo pida. */
const PROHIBIDO = [
  "Bash(git push --force*)",
  "Bash(git push -f*)",
  "Bash(git push --force-with-lease*)",
  "Bash(git push origin main*)",
  "Bash(git push origin HEAD:main*)",
  "Bash(gh pr merge*)",
  "Bash(gh repo *)",
  "Bash(gh secret *)",
  "Bash(gcloud *)",
  "Bash(gsutil *)",
  "Bash(firebase *)",
  "Bash(npx firebase*)",
];

export const AGENTES = {
  analista: {
    prompt: "automation/analyst-prompt.md",
    modelo: "MODELO_ANALISTA",
    presupuesto: "PRESUPUESTO_ANALISTA",
    presupuestoBase: 2,
    permitidos: PERMISOS_LECTURA,
  },
  revisor: {
    prompt: "automation/reviewer-prompt.md",
    modelo: "MODELO_REVISOR",
    presupuesto: "PRESUPUESTO_REVISOR",
    presupuestoBase: 3,
    permitidos: [...PERMISOS_LECTURA, "Bash(gh pr view *)", "Bash(gh pr review *)", "Bash(gh pr comment *)", "Bash(gh api *)"],
  },
  corrector: {
    prompt: "automation/fixer-prompt.md",
    modelo: "MODELO_CORRECTOR",
    presupuesto: "PRESUPUESTO_CORRECTOR",
    presupuestoBase: 15,
    // Compila, prueba, hace commits, push y abre PR: corre sin pedir permisos dentro del contenedor.
    permitidos: null,
  },
};

const CONTEXTO =
  "Corres sin supervisión en un Cloud Run Job de Liverpool, no en Cursor. La carpeta actual es el repo " +
  "del monitor y los repos de las apps están junto a ella. Las referencias a herramientas de Cursor " +
  "(memorias, Send to Slack, Comment on pull request, crear pull requests) ya están resueltas en el " +
  "prompt con comandos. Escribe todo en español.";

/** Los argumentos de `claude` para un agente, sin el prompt (que va por stdin). */
export function argumentosClaude(agente, env = process.env) {
  const def = AGENTES[agente];
  if (!def) throw new Error(`agente sin modelo: ${agente}`);
  const args = [
    "-p",
    "--output-format",
    "text",
    "--model",
    env[def.modelo] || env.MODELO_CLAUDE || "claude-sonnet-4-6",
    "--max-budget-usd",
    String(Number(env[def.presupuesto]) || def.presupuestoBase),
    "--append-system-prompt",
    CONTEXTO,
    "--disallowedTools",
    ...PROHIBIDO,
  ];
  if (def.permitidos) args.push("--allowedTools", ...def.permitidos);
  else args.push("--dangerously-skip-permissions");
  return args;
}

/** El mensaje para el agente: su prompt y, al final, el payload del webhook. */
export function mensajeClaude(prompt, payload) {
  return `${prompt.trim()}\n\nPayload del webhook:\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
}
