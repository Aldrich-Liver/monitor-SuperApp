/**
 * Reemplaza las "memorias" de Cursor: guarda texto por nombre en un bucket de Cloud Storage
 * (`ESTADO_BUCKET`). Sin bucket, usa la carpeta `.nube-estado/` para probar en local.
 *
 *   node nube/estado.js leer crashlytics-monitor-state .monitor/state.json
 *   node nube/estado.js guardar crashlytics-monitor-state .monitor/state.next.json
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tokenCuentaServicio } from "./gcp.js";

const LOCAL = ".nube-estado";
const NOMBRE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function validar(nombre) {
  if (!NOMBRE.test(nombre)) throw new Error(`nombre de estado inválido: ${nombre}`);
}

const objeto = (nombre) => `estado/${nombre}.json`;

/** El contenido guardado con `nombre`, o `null` si no existe. */
export async function leerEstado(nombre, { bucket = process.env.ESTADO_BUCKET, fetchFn = fetch } = {}) {
  validar(nombre);
  if (!bucket) {
    const ruta = join(LOCAL, `${nombre}.json`);
    return existsSync(ruta) ? readFileSync(ruta, "utf8") : null;
  }
  const token = await tokenCuentaServicio({ fetchFn });
  const url = `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(objeto(nombre))}?alt=media`;
  const res = await fetchFn(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Cloud Storage ${res.status} al leer ${nombre}`);
  return res.text();
}

/** Reemplaza el contenido guardado con `nombre`. */
export async function guardarEstado(nombre, contenido, { bucket = process.env.ESTADO_BUCKET, fetchFn = fetch } = {}) {
  validar(nombre);
  if (!bucket) {
    mkdirSync(LOCAL, { recursive: true });
    writeFileSync(join(LOCAL, `${nombre}.json`), contenido);
    return;
  }
  const token = await tokenCuentaServicio({ fetchFn });
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(objeto(nombre))}`;
  const res = await fetchFn(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: contenido,
  });
  if (!res.ok) throw new Error(`Cloud Storage ${res.status} al guardar ${nombre}`);
}

/** Copia el estado guardado a `archivo`. Regresa `false` si no había nada guardado. */
export async function estadoAArchivo(nombre, archivo, opciones) {
  const contenido = await leerEstado(nombre, opciones);
  if (contenido === null) return false;
  mkdirSync(dirname(archivo), { recursive: true });
  writeFileSync(archivo, contenido);
  return true;
}

/** Guarda el contenido exacto de `archivo`. Regresa `false` si el archivo no existe. */
export async function archivoAEstado(nombre, archivo, opciones) {
  if (!existsSync(archivo)) return false;
  await guardarEstado(nombre, readFileSync(archivo, "utf8"), opciones);
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [accion, nombre, archivo] = process.argv.slice(2);
  if (!["leer", "guardar"].includes(accion) || !nombre || !archivo) {
    console.error("Uso: node nube/estado.js leer|guardar <nombre> <archivo>");
    process.exit(2);
  }
  const ok = accion === "leer" ? await estadoAArchivo(nombre, archivo) : await archivoAEstado(nombre, archivo);
  console.log(ok ? `${accion === "leer" ? "Leído" : "Guardado"}: ${nombre}` : `Sin datos: ${nombre}`);
}
