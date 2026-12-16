import { timingSafeEqual } from "crypto";
import { NextResponse, type NextRequest } from "next/server";

// Respuesta uniforme para los 4 códigos de error que define el contrato
// de esta integración — nunca se filtra el detalle real de un error 500
// (mensaje de Postgres, stack, etc.) a un consumidor externo.
function errorJson(status: number, mensaje: string) {
  return NextResponse.json({ error: mensaje }, { status });
}

export const ERROR_401 = () => errorJson(401, "No autorizado.");
export const ERROR_429 = () => errorJson(429, "Demasiadas solicitudes — intenta de nuevo en un minuto.");
export function error400(mensaje: string) {
  return errorJson(400, mensaje);
}
export const ERROR_500 = () => errorJson(500, "Error interno.");

// Comparación de tiempo constante — nunca "===" directo, que permite
// deducir la clave correcta carácter por carácter midiendo cuánto tarda
// cada intento fallido. timingSafeEqual exige buffers del MISMO largo
// (lanza una excepción si no), así que el largo se compara ANTES —esa
// comparación de largo sí es rápida/variable, pero no revela nada útil
// de la clave en sí, solo su longitud.
function compararEnTiempoConstante(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// Falla CERRADO: sin env var configurada, cualquier clave (incluida una
// vacía) se rechaza — nunca "si no hay clave configurada, dejar pasar".
export function tieneClaveValida(request: NextRequest): boolean {
  const claveEsperada = process.env.ATENCION_IA_API_KEY;
  if (!claveEsperada) return false;
  const claveRecibida = request.headers.get("x-integration-key");
  if (!claveRecibida) return false;
  return compararEnTiempoConstante(claveRecibida, claveEsperada);
}

// Rate limit en memoria, SOLO para estas rutas — ventana fija de 60s por
// IP. Vive en una Map a nivel de módulo: se reinicia solo si la función
// serverless se recicla/arranca en frío, y no se comparte entre
// instancias concurrentes de Vercel (cada una lleva su propio conteo).
// Para un volumen moderado (un bot, no miles de usuarios concurrentes)
// es un límite razonable "best effort" — si se necesita un tope exacto
// y compartido de verdad, hay que pasar a algo externo (ej. Upstash).
const LIMITE_POR_MINUTO = 60;
const VENTANA_MS = 60_000;
const conteoPorIp = new Map<string, { inicio: number; conteo: number }>();

export function dentroDelLimite(request: NextRequest): boolean {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "desconocida";
  const ahora = Date.now();
  const actual = conteoPorIp.get(ip);

  if (!actual || ahora - actual.inicio >= VENTANA_MS) {
    conteoPorIp.set(ip, { inicio: ahora, conteo: 1 });
    return true;
  }
  if (actual.conteo >= LIMITE_POR_MINUTO) return false;
  actual.conteo += 1;
  return true;
}

// Centraliza la validación de clave + límite para los 3 endpoints —
// devuelve la respuesta de error lista para retornar, o null si puede
// seguir.
export function validarAccesoIntegracion(request: NextRequest): NextResponse | null {
  if (!tieneClaveValida(request)) return ERROR_401();
  if (!dentroDelLimite(request)) return ERROR_429();
  return null;
}

export function empresaIdIntegracion(): string | null {
  return process.env.ATENCION_IA_EMPRESA_ID || null;
}

// Quita tildes y pasa a minúsculas — NO toca espacios ni otros
// caracteres, a diferencia de sinAcentosNiEspacios() (cobranza-adjuntos.ts),
// que sí los quita porque arma un nombre de archivo, no un texto de
// búsqueda donde "pan frances" tiene que seguir siendo dos palabras.
export function normalizarTexto(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

// Tolerancia de plural MUY básica (quita una "s" final de cada palabra
// antes de comparar) — no es un stemmer real, solo cubre el caso común
// "panes"/"pan", "donas"/"dona". Un plural irregular ("panes" de "pan"
// ya lo cubre esta regla simple, pero "luces"/"luz" no).
function sinPluralSimple(palabra: string): string {
  return palabra.endsWith("es") && palabra.length > 3
    ? palabra.slice(0, -2)
    : palabra.endsWith("s") && palabra.length > 3
      ? palabra.slice(0, -1)
      : palabra;
}

// true si TODAS las palabras del texto buscado aparecen (como substring,
// tolerando plural simple) en el nombre del producto — ambos ya deben
// venir pasados por normalizarTexto().
export function coincideTexto(nombreNormalizado: string, textoBuscadoNormalizado: string): boolean {
  const palabrasNombre = nombreNormalizado.split(/\s+/).map(sinPluralSimple);
  const palabrasBusqueda = textoBuscadoNormalizado.split(/\s+/).filter(Boolean).map(sinPluralSimple);
  if (palabrasBusqueda.length === 0) return false;
  return palabrasBusqueda.every((p) => palabrasNombre.some((n) => n.includes(p)));
}

// Últimos 9 dígitos (celular peruano sin el "+51") — se descarta todo lo
// que no sea dígito (espacios, guiones, "+51", paréntesis) antes de
// comparar, para que "+51 987 654 321", "987-654-321" y "987654321"
// califiquen como el mismo número.
export function normalizarTelefono(telefono: string): string {
  const soloDigitos = telefono.replace(/\D/g, "");
  return soloDigitos.slice(-9);
}

// Solo letras/números/guiones — un código de barras o de proveedor real
// nunca trae comas ni paréntesis; rechazar cualquier otra cosa evita que
// un valor con esos caracteres se cuele dentro del filtro .or(...) de
// PostgREST (que SÍ usa comas/paréntesis como sintaxis).
export function esCodigoSeguro(codigo: string): boolean {
  return /^[A-Za-z0-9_-]{1,50}$/.test(codigo);
}
