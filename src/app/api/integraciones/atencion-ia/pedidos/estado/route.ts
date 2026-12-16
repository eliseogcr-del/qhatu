import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/utils/supabase/admin";
import { ESTADO_LABEL, type EstadoPedido } from "@/lib/pedido-estados";
import {
  validarAccesoIntegracion,
  empresaIdIntegracion,
  normalizarTelefono,
  error400,
  ERROR_500,
} from "@/lib/integraciones/atencion-ia";

// Mismo mensaje tanto si el pedido no existe como si existe pero el
// teléfono no coincide — así no se puede usar esta ruta para "probar"
// códigos de pedido al azar y descubrir cuáles son reales.
const NO_ENCONTRADO = "No se encontró un pedido con ese número y teléfono.";

export async function POST(request: NextRequest) {
  const errorAcceso = validarAccesoIntegracion(request);
  if (errorAcceso) return errorAcceso;

  const empresaId = empresaIdIntegracion();
  if (!empresaId) return ERROR_500();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error400("Cuerpo inválido: se esperaba JSON.");
  }
  if (typeof body !== "object" || body === null) {
    return error400("Cuerpo inválido: se esperaba un objeto JSON.");
  }

  const { numeroPedido, telefono } = body as Record<string, unknown>;
  if (typeof numeroPedido !== "string" || !numeroPedido.trim()) {
    return error400('"numeroPedido" es obligatorio.');
  }
  if (typeof telefono !== "string" || !telefono.trim()) {
    return error400('"telefono" es obligatorio.');
  }

  const telefonoNormalizado = normalizarTelefono(telefono);
  if (telefonoNormalizado.length !== 9) {
    return error400('"telefono" debe tener al menos 9 dígitos.');
  }

  const supabase = createAdminClient();

  try {
    const { data: dataRaw, error } = await supabase
      .rpc("buscar_pedido_por_codigo", {
        p_empresa_id: empresaId,
        p_codigo: numeroPedido.trim(),
      })
      .maybeSingle();

    if (error) throw error;
    if (!dataRaw) {
      return NextResponse.json({ error: NO_ENCONTRADO }, { status: 404 });
    }

    // Sin tipos generados de Supabase en este proyecto, el retorno de una
    // función que devuelve "table(...)" (a diferencia del resto de RPCs
    // de la app, que devuelven un escalar) no se infiere solo.
    const data = dataRaw as {
      id: string;
      estado: string;
      fecha_entrega_requerida: string | null;
      cliente_telefono: string | null;
    };

    const telefonoPedido = data.cliente_telefono ? normalizarTelefono(data.cliente_telefono) : "";
    if (!telefonoPedido || telefonoPedido !== telefonoNormalizado) {
      return NextResponse.json({ error: NO_ENCONTRADO }, { status: 404 });
    }

    const estado = data.estado as EstadoPedido;
    return NextResponse.json({
      numeroPedido: data.id.slice(0, 8).toUpperCase(),
      estado: ESTADO_LABEL[estado] ?? data.estado,
      fechaEntregaPrevista: data.fecha_entrega_requerida ?? null,
    });
  } catch {
    return ERROR_500();
  }
}
