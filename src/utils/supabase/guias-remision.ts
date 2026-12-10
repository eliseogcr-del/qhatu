import { createClient } from "./server";
import type { NubefactGuiaItem, NubefactGuiaRemitenteRequest } from "../nubefact";
import { hoyLima } from "@/lib/fecha";

// Catálogo 06 de SUNAT, acotado a lo que la ficha de cliente permite
// elegir (DNI/RUC/CE) — a diferencia de tipoDocumentoNubefact (factura/
// boleta, que acepta "-" para "sin documento"), acá no hay valor válido
// para eso: la guía exige uno de estos tres.
function tipoDocumentoGuia(tipoDocumentoCliente: string): number | null {
  switch (tipoDocumentoCliente) {
    case "RUC":
      return 6;
    case "DNI":
      return 1;
    case "CE":
      return 4;
    default:
      return null;
  }
}

// "YYYY-MM-DD" (como lo guarda Postgres) -> "DD-MM-YYYY" (como lo pide Nubefact).
function formatearFechaGuia(fechaIso: string): string {
  const [anio, mes, dia] = fechaIso.split("-");
  return `${dia}-${mes}-${anio}`;
}

// Mismo bug que tenía fechaDeHoy en comprobantes.ts: un new Date() directo
// usa la zona del servidor (UTC), que entre las 7pm y la medianoche en
// Lima ya cayó en el día siguiente — la guía se mandaba fechada "mañana"
// y Nubefact la rechazaba por estar en el futuro.
function fechaDeHoyGuia(): string {
  return formatearFechaGuia(hoyLima());
}

type DatosGuiaRemitente = Omit<
  NubefactGuiaRemitenteRequest,
  "operacion" | "tipo_de_comprobante" | "serie" | "numero"
>;

// Arma todo el cuerpo de la Guía de Remisión Remitente a partir de un
// reparto ya guardado — el llamador (generarGuiaRemision) solo le agrega
// serie/numero, que dependen de configuracion_facturacion y de cuántas
// guías van emitidas, algo ajeno a este armado. Grimana Food solo emite
// GRE Remitente (nunca Transportista, ver comentario en la migración de
// guias_remision), así que el tipo de comprobante siempre es 7.
export async function construirDatosGuiaRemitente(
  supabase: Awaited<ReturnType<typeof createClient>>,
  repartoId: string,
): Promise<{ datos: DatosGuiaRemitente } | { error: string }> {
  const { data: reparto } = await supabase
    .from("repartos")
    .select(
      `id, tipo_transporte, transportista_nombre, transportista_ruc, placa_numero,
       peso_bruto_total, numero_de_bultos, repartidor_id, fecha_reparto, pedido_id,
       pedidos (
         cliente_id, almacen_id, fecha,
         clientes ( tipo_documento, numero_documento, nombre, direccion, ubigeo ),
         almacenes ( direccion, ubigeo )
       )`,
    )
    .eq("id", repartoId)
    .single();

  if (!reparto) return { error: "No se encontró el reparto." };

  const pedido = reparto.pedidos as unknown as {
    cliente_id: string;
    almacen_id: string;
    fecha: string;
    clientes: {
      tipo_documento: string;
      numero_documento: string;
      nombre: string;
      direccion: string | null;
      ubigeo: string | null;
    } | null;
    almacenes: { direccion: string | null; ubigeo: string | null } | null;
  } | null;

  if (!pedido) return { error: "El reparto no tiene un pedido asociado." };

  const cliente = pedido.clientes;
  const almacen = pedido.almacenes;

  if (!cliente) return { error: "El pedido no tiene cliente asociado." };
  if (!almacen) return { error: "El pedido no tiene almacén asociado." };

  if (!almacen.ubigeo) {
    return {
      error:
        "Falta el ubigeo del almacén de origen. Complétalo en Administración → Almacenes.",
    };
  }
  if (!almacen.direccion) {
    return {
      error: "Falta la dirección del almacén de origen. Complétala en Administración → Almacenes.",
    };
  }
  if (!cliente.ubigeo) {
    return {
      error: "Falta el ubigeo del cliente de destino. Complétalo en la ficha del cliente.",
    };
  }
  if (!cliente.direccion) {
    return { error: "Falta la dirección del cliente de destino. Complétala en Clientes." };
  }
  if (!reparto.placa_numero) {
    return { error: "Falta la placa del vehículo en este reparto." };
  }
  if (!reparto.peso_bruto_total || reparto.peso_bruto_total <= 0) {
    return { error: "Falta el peso bruto total del reparto." };
  }
  if (!reparto.numero_de_bultos || reparto.numero_de_bultos <= 0) {
    return { error: "Falta el número de bultos del reparto." };
  }

  const tipoDocDestinatario = tipoDocumentoGuia(cliente.tipo_documento);
  if (tipoDocDestinatario === null) {
    return {
      error:
        "El cliente debe tener DNI, RUC o Carné de extranjería para la guía de remisión.",
    };
  }

  const fechaTraslado = formatearFechaGuia(reparto.fecha_reparto ?? pedido.fecha);
  const esPrivado = reparto.tipo_transporte !== "delivery_subcontratado";

  let datosTransporte: Partial<NubefactGuiaRemitenteRequest>;

  if (esPrivado) {
    if (!reparto.repartidor_id) {
      return { error: "Selecciona el repartidor/conductor de este reparto." };
    }
    const { data: conductor } = await supabase
      .from("usuarios")
      .select("nombre, apellidos, dni, licencia_conducir")
      .eq("id", reparto.repartidor_id)
      .single();

    if (!conductor?.dni || !conductor.apellidos || !conductor.licencia_conducir) {
      return {
        error:
          "Faltan datos del conductor (DNI, apellidos o licencia). Complétalos en Usuarios.",
      };
    }

    datosTransporte = {
      conductor_documento_tipo: "1",
      conductor_documento_numero: conductor.dni,
      conductor_nombre: conductor.nombre ?? "",
      conductor_apellidos: conductor.apellidos,
      conductor_numero_licencia: conductor.licencia_conducir,
    };
  } else {
    if (!reparto.transportista_nombre || !reparto.transportista_ruc) {
      return { error: "Faltan los datos del transportista (nombre y RUC) en este reparto." };
    }
    datosTransporte = {
      transportista_documento_tipo: "6",
      transportista_documento_numero: reparto.transportista_ruc,
      transportista_denominacion: reparto.transportista_nombre,
      fecha_de_entrega_al_transportista: fechaTraslado,
    };
  }

  const { data: detalle } = await supabase
    .from("pedido_detalle")
    .select("cantidad, productos(nombre)")
    .eq("pedido_id", reparto.pedido_id);

  if (!detalle || detalle.length === 0) {
    return { error: "El pedido no tiene productos." };
  }

  const items: NubefactGuiaItem[] = detalle.map((d) => ({
    unidad_de_medida: "NIU",
    descripcion: (d.productos as unknown as { nombre: string } | null)?.nombre ?? "Producto",
    cantidad: String(d.cantidad),
  }));

  const datos: DatosGuiaRemitente = {
    cliente_tipo_de_documento: tipoDocDestinatario,
    cliente_numero_de_documento: cliente.numero_documento,
    cliente_denominacion: cliente.nombre,
    cliente_direccion: cliente.direccion,
    fecha_de_emision: fechaDeHoyGuia(),
    motivo_de_traslado: "01", // Venta — la única razón por la que se traslada mercadería acá
    peso_bruto_total: String(reparto.peso_bruto_total),
    peso_bruto_unidad_de_medida: "KGM",
    numero_de_bultos: String(reparto.numero_de_bultos),
    tipo_de_transporte: esPrivado ? "02" : "01",
    fecha_de_inicio_de_traslado: fechaTraslado,
    transportista_placa_numero: reparto.placa_numero,
    punto_de_partida_ubigeo: almacen.ubigeo,
    punto_de_partida_direccion: almacen.direccion,
    punto_de_llegada_ubigeo: cliente.ubigeo,
    punto_de_llegada_direccion: cliente.direccion,
    enviar_automaticamente_al_cliente: "false",
    items,
    ...datosTransporte,
  };

  return { datos };
}

// Mismo armado que construirDatosGuiaRemitente, pero para un comprobante
// libre: el cliente sale de comprobantes.cliente_id directo (no de un
// pedido), y los datos de transporte (placa, peso, bultos, conductor/
// transportista) siempre se reciben escritos a mano en el formulario de
// generación — ni un pedido ni un comprobante libre tienen de dónde
// sacarlos solos.
//
// Los ITEMS y el ALMACÉN DE ORIGEN sí tienen dos fuentes posibles:
// - pedidoId presente ("vincular a un pedido"): salen de ese pedido
//   (pedido_detalle + pedido.almacen_id), igual que ya hace
//   construirDatosGuiaRemitente para un reparto — para cuando el
//   comprobante libre regulariza un pedido real y conviene declarar lo
//   que de verdad se está trasladando, no reescribirlo a mano.
// - pedidoId ausente ("completar manualmente"): salen de
//   comprobante_libre_detalle (las líneas del propio comprobante) y de
//   almacenId, que en ese caso lo elige la persona en el formulario.
export async function construirDatosGuiaRemitenteLibre(
  supabase: Awaited<ReturnType<typeof createClient>>,
  params: {
    comprobanteId: string;
    almacenId: string | null;
    pedidoId: string | null;
    tipoTransporte: string;
    placaNumero: string;
    pesoBrutoTotal: number;
    numeroDeBultos: number;
    transportistaNombre: string | null;
    transportistaRuc: string | null;
    repartidorId: string | null;
  },
): Promise<{ datos: DatosGuiaRemitente; almacenId: string } | { error: string }> {
  const {
    comprobanteId,
    almacenId,
    pedidoId,
    tipoTransporte,
    placaNumero,
    pesoBrutoTotal,
    numeroDeBultos,
    transportistaNombre,
    transportistaRuc,
    repartidorId,
  } = params;

  const [{ data: comprobante }, { data: pedido }] = await Promise.all([
    supabase
      .from("comprobantes")
      .select(
        "id, fecha_emision, clientes(tipo_documento, numero_documento, nombre, direccion, ubigeo)",
      )
      .eq("id", comprobanteId)
      .single(),
    pedidoId
      ? supabase.from("pedidos").select("almacen_id").eq("id", pedidoId).single()
      : Promise.resolve({ data: null }),
  ]);

  if (!comprobante) return { error: "No se encontró el comprobante." };
  if (pedidoId && !pedido) return { error: "No se encontró el pedido seleccionado." };

  const almacenOrigenId = pedidoId ? pedido!.almacen_id : almacenId;
  if (!almacenOrigenId) {
    return {
      error: pedidoId
        ? "El pedido seleccionado no tiene almacén asociado."
        : "Selecciona el almacén de origen del traslado.",
    };
  }

  const { data: almacen } = await supabase
    .from("almacenes")
    .select("direccion, ubigeo")
    .eq("id", almacenOrigenId)
    .single();

  const cliente = comprobante.clientes as unknown as {
    tipo_documento: string;
    numero_documento: string;
    nombre: string;
    direccion: string | null;
    ubigeo: string | null;
  } | null;

  if (!cliente) return { error: "El comprobante no tiene cliente asociado." };
  if (!almacen) return { error: "Selecciona el almacén de origen del traslado." };

  if (!almacen.ubigeo) {
    return {
      error: "Falta el ubigeo del almacén de origen. Complétalo en Administración → Almacenes.",
    };
  }
  if (!almacen.direccion) {
    return {
      error: "Falta la dirección del almacén de origen. Complétala en Administración → Almacenes.",
    };
  }
  if (!cliente.ubigeo) {
    return { error: "Falta el ubigeo del cliente de destino. Complétalo en la ficha del cliente." };
  }
  if (!cliente.direccion) {
    return { error: "Falta la dirección del cliente de destino. Complétala en Clientes." };
  }
  if (!placaNumero) return { error: "Falta la placa del vehículo." };
  if (!(pesoBrutoTotal > 0)) return { error: "Falta el peso bruto total del traslado." };
  if (!(numeroDeBultos > 0)) return { error: "Falta el número de bultos del traslado." };

  const tipoDocDestinatario = tipoDocumentoGuia(cliente.tipo_documento);
  if (tipoDocDestinatario === null) {
    return {
      error: "El cliente debe tener DNI, RUC o Carné de extranjería para la guía de remisión.",
    };
  }

  const fechaTraslado = fechaDeHoyGuia();
  const esPrivado = tipoTransporte !== "delivery_subcontratado";

  let datosTransporte: Partial<NubefactGuiaRemitenteRequest>;

  if (esPrivado) {
    if (!repartidorId) return { error: "Selecciona el repartidor/conductor de este traslado." };
    const { data: conductor } = await supabase
      .from("usuarios")
      .select("nombre, apellidos, dni, licencia_conducir")
      .eq("id", repartidorId)
      .single();

    if (!conductor?.dni || !conductor.apellidos || !conductor.licencia_conducir) {
      return {
        error: "Faltan datos del conductor (DNI, apellidos o licencia). Complétalos en Usuarios.",
      };
    }

    datosTransporte = {
      conductor_documento_tipo: "1",
      conductor_documento_numero: conductor.dni,
      conductor_nombre: conductor.nombre ?? "",
      conductor_apellidos: conductor.apellidos,
      conductor_numero_licencia: conductor.licencia_conducir,
    };
  } else {
    if (!transportistaNombre || !transportistaRuc) {
      return { error: "Faltan los datos del transportista (nombre y RUC)." };
    }
    datosTransporte = {
      transportista_documento_tipo: "6",
      transportista_documento_numero: transportistaRuc,
      transportista_denominacion: transportistaNombre,
      fecha_de_entrega_al_transportista: fechaTraslado,
    };
  }

  // Vinculado a un pedido: los items son los del pedido real (lo que de
  // verdad se traslada), no las líneas del comprobante (que pueden ser
  // solo el monto facturado, ej. un anticipo parcial) — mismo criterio
  // que usa Reparto.
  const items: NubefactGuiaItem[] = pedidoId
    ? await (async () => {
        const { data: detallePedido } = await supabase
          .from("pedido_detalle")
          .select("cantidad, productos(nombre)")
          .eq("pedido_id", pedidoId);
        return (detallePedido ?? []).map((d) => ({
          unidad_de_medida: "NIU",
          descripcion: (d.productos as unknown as { nombre: string } | null)?.nombre ?? "Producto",
          cantidad: String(d.cantidad),
        }));
      })()
    : await (async () => {
        const { data: detalleLibre } = await supabase
          .from("comprobante_libre_detalle")
          .select("descripcion, cantidad")
          .eq("comprobante_id", comprobanteId);
        return (detalleLibre ?? []).map((d) => ({
          unidad_de_medida: "NIU",
          descripcion: d.descripcion,
          cantidad: String(d.cantidad),
        }));
      })();

  if (items.length === 0) {
    return {
      error: pedidoId ? "El pedido seleccionado no tiene productos." : "El comprobante no tiene líneas.",
    };
  }

  const datos: DatosGuiaRemitente = {
    cliente_tipo_de_documento: tipoDocDestinatario,
    cliente_numero_de_documento: cliente.numero_documento,
    cliente_denominacion: cliente.nombre,
    cliente_direccion: cliente.direccion,
    fecha_de_emision: fechaDeHoyGuia(),
    motivo_de_traslado: "01",
    peso_bruto_total: String(pesoBrutoTotal),
    peso_bruto_unidad_de_medida: "KGM",
    numero_de_bultos: String(numeroDeBultos),
    tipo_de_transporte: esPrivado ? "02" : "01",
    fecha_de_inicio_de_traslado: fechaTraslado,
    transportista_placa_numero: placaNumero,
    punto_de_partida_ubigeo: almacen.ubigeo,
    punto_de_partida_direccion: almacen.direccion,
    punto_de_llegada_ubigeo: cliente.ubigeo,
    punto_de_llegada_direccion: cliente.direccion,
    enviar_automaticamente_al_cliente: "false",
    items,
    ...datosTransporte,
  };

  return { datos, almacenId: almacenOrigenId };
}
