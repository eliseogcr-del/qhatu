"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/utils/supabase/server";
import { requireComercial, resolverAlmacenId } from "@/utils/supabase/session";
import { esAlmacenDigital, resolverPrecios } from "@/utils/supabase/precios";

// Compartido entre createCotizacion y updateCotizacion: valida las
// líneas, resuelve precios (si el vendedor tiene precios bloqueados) y
// calcula IGV/subtotal/total — todo lo que no depende de si la
// cotización es nueva o ya existía.
async function validarYArmarCotizacion(
  supabase: Awaited<ReturnType<typeof createClient>>,
  session: { empresaId: string; almacenId: string | null; preciosBloqueados: boolean },
  formData: FormData,
  redirectBase: string,
) {
  const { empresaId, almacenId, preciosBloqueados } = session;

  const clienteId = String(formData.get("cliente_id") ?? "") || null;
  const prospectoNombre = String(formData.get("prospecto_nombre") ?? "").trim() || null;
  const prospectoRuc = String(formData.get("prospecto_ruc") ?? "").trim() || null;
  const prospectoTelefono = String(formData.get("prospecto_telefono") ?? "").trim() || null;
  const prospectoCorreo = String(formData.get("prospecto_correo") ?? "").trim() || null;
  const moneda = String(formData.get("moneda") ?? "PEN");
  const ofertaValidaHasta = String(formData.get("oferta_valida_hasta") ?? "") || null;
  const fechaEntrega = String(formData.get("fecha_entrega") ?? "") || null;
  const lugarEntrega = String(formData.get("lugar_entrega") ?? "").trim() || null;

  if (!clienteId && !prospectoNombre) {
    redirect(
      `${redirectBase}?error=${encodeURIComponent("Selecciona un cliente registrado o ingresa el nombre del prospecto.")}`,
    );
  }

  const productoIds = formData.getAll("producto_id[]").map(String);
  const cantidades = formData.getAll("cantidad[]").map(Number);
  const precios = formData.getAll("precio_unitario[]").map(Number);
  const unidadesMedidaIds = formData.getAll("unidad_medida_id[]").map(String);

  const lineasConProducto = productoIds
    .map((producto_id, i) => ({
      producto_id,
      cantidad: cantidades[i],
      precio_unitario: precios[i],
      unidad_medida_id: unidadesMedidaIds[i] || null,
    }))
    .filter((l) => l.producto_id);

  if (lineasConProducto.length === 0) {
    redirect(
      `${redirectBase}?error=${encodeURIComponent("Agrega al menos un producto a la cotización.")}`,
    );
  }

  if (lineasConProducto.some((l) => !(l.cantidad > 0) || !(l.precio_unitario > 0))) {
    redirect(
      `${redirectBase}?error=${encodeURIComponent("Cada producto debe tener una cantidad y un precio unitario mayores a 0.")}`,
    );
  }

  const productoIdsUnicos = new Set(lineasConProducto.map((l) => l.producto_id));
  if (productoIdsUnicos.size !== lineasConProducto.length) {
    redirect(
      `${redirectBase}?error=${encodeURIComponent("Hay un producto repetido en la cotización. Cada producto debe aparecer una sola vez.")}`,
    );
  }

  // Una cotización no tiene almacén propio, así que el canal (campo vs.
  // digital) se toma del almacén fijo del vendedor que la está creando —
  // igual que cuando ese mismo vendedor registra un pedido o una venta. Un
  // admin (sin almacén fijo) cae al canal campo por defecto.
  let lineasConPrecio = lineasConProducto;
  if (preciosBloqueados) {
    const esDigital = await esAlmacenDigital(supabase, almacenId);
    const precios = await resolverPrecios(supabase, {
      empresaId,
      clienteId,
      esDigital,
      lineas: lineasConProducto.map((l) => ({
        productoId: l.producto_id,
        unidadMedidaId: l.unidad_medida_id,
      })),
    });
    lineasConPrecio = lineasConProducto.map((l) => ({
      ...l,
      precio_unitario: precios.get(l.producto_id) ?? l.precio_unitario,
    }));
  }

  // El % de IGV es el mismo que usan Ventas (configuracion_facturacion) —
  // una sola fuente para no volver a desfasarse.
  const { data: configFacturacion } = await supabase
    .from("configuracion_facturacion")
    .select("porcentaje_igv")
    .eq("empresa_id", empresaId)
    .maybeSingle();

  const porcentajeIgv = configFacturacion?.porcentaje_igv ?? 10.5;

  // El precio unitario ya incluye el impuesto (igual que en Nota de
  // venta/Boleta) — el impuesto se extrae del total de cada línea, no se
  // suma encima de un precio sin impuesto.
  const lineas = lineasConPrecio.map((l) => {
    const lineaTotal = Math.round(l.cantidad * l.precio_unitario * 100) / 100;
    const valorUnitario = l.precio_unitario / (1 + porcentajeIgv / 100);
    const subtotalSinIgv = Math.round(l.cantidad * valorUnitario * 100) / 100;
    return {
      ...l,
      subtotal: lineaTotal,
      subtotalSinIgv,
      igvLinea: Math.round((lineaTotal - subtotalSinIgv) * 100) / 100,
    };
  });

  const subtotal = Math.round(lineas.reduce((acc, l) => acc + l.subtotalSinIgv, 0) * 100) / 100;
  const igv = Math.round(lineas.reduce((acc, l) => acc + l.igvLinea, 0) * 100) / 100;
  const total = Math.round(lineas.reduce((acc, l) => acc + l.subtotal, 0) * 100) / 100;

  return {
    clienteId,
    prospectoNombre,
    prospectoRuc,
    prospectoTelefono,
    prospectoCorreo,
    moneda,
    ofertaValidaHasta,
    fechaEntrega,
    lugarEntrega,
    porcentajeIgv,
    lineas,
    subtotal,
    igv,
    total,
  };
}

export async function createCotizacion(formData: FormData) {
  const supabase = await createClient();
  const { userId, empresaId, almacenId, preciosBloqueados } = await requireComercial(supabase);

  const datos = await validarYArmarCotizacion(
    supabase,
    { empresaId, almacenId, preciosBloqueados },
    formData,
    "/cotizaciones/nuevo",
  );

  // El numero_inicial de la correlativa es propio de cotizaciones, no
  // compartido con validarYArmarCotizacion (que no lo necesita al editar,
  // ya que una cotización existente conserva su número).
  const { data: config } = await supabase
    .from("configuracion_cotizaciones")
    .select("numero_inicial")
    .eq("empresa_id", empresaId)
    .maybeSingle();

  // Reserva atómica (función de base de datos con su propio contador) —
  // nunca con un "select max(numero) + 1" desde acá, que bajo dos
  // cotizaciones casi simultáneas puede devolver el mismo número dos
  // veces (ver migración 20261029000000).
  const { data: numero, error: numeroError } = await supabase.rpc(
    "siguiente_numero_cotizacion",
    { p_empresa_id: empresaId, p_numero_inicial: config?.numero_inicial ?? 1 },
  );

  if (numeroError || numero === null) {
    redirect(
      `/cotizaciones/nuevo?error=${encodeURIComponent(numeroError?.message ?? "No se pudo reservar el número de la cotización.")}`,
    );
  }

  const { data: cotizacion, error: cotizacionError } = await supabase
    .from("cotizaciones")
    .insert({
      empresa_id: empresaId,
      numero,
      usuario_id: userId,
      cliente_id: datos.clienteId,
      prospecto_nombre: datos.clienteId ? null : datos.prospectoNombre,
      prospecto_ruc: datos.clienteId ? null : datos.prospectoRuc,
      prospecto_telefono: datos.clienteId ? null : datos.prospectoTelefono,
      prospecto_correo: datos.clienteId ? null : datos.prospectoCorreo,
      moneda: datos.moneda,
      oferta_valida_hasta: datos.ofertaValidaHasta,
      fecha_entrega: datos.fechaEntrega,
      lugar_entrega: datos.lugarEntrega,
      porcentaje_igv: datos.porcentajeIgv,
      subtotal: datos.subtotal,
      igv: datos.igv,
      total: datos.total,
    })
    .select("id")
    .single();

  if (cotizacionError || !cotizacion) {
    redirect(
      `/cotizaciones/nuevo?error=${encodeURIComponent(cotizacionError?.message ?? "No se pudo crear la cotización.")}`,
    );
  }

  const { error: detalleError } = await supabase.from("cotizacion_detalle").insert(
    datos.lineas.map((l) => ({
      producto_id: l.producto_id,
      cantidad: l.cantidad,
      precio_unitario: l.precio_unitario,
      unidad_medida_id: l.unidad_medida_id,
      subtotal: l.subtotal,
      cotizacion_id: cotizacion.id,
    })),
  );

  if (detalleError) {
    redirect(`/cotizaciones/nuevo?error=${encodeURIComponent(detalleError.message)}`);
  }

  revalidatePath("/cotizaciones");
  redirect(`/cotizaciones/${cotizacion.id}`);
}

// Solo una cotización "Vigente" (todavía sin pedido_id) se puede editar —
// una ya convertida en pedido quedó ligada a ese pedido con su propio
// detalle, editar la cotización después ya no tendría ningún efecto real
// y solo confundiría (el pedido no se actualiza solo).
export async function updateCotizacion(cotizacionId: string, formData: FormData) {
  const supabase = await createClient();
  const { empresaId, almacenId, preciosBloqueados } = await requireComercial(supabase);
  const redirectBase = `/cotizaciones/${cotizacionId}/editar`;

  const { data: cotizacionActual } = await supabase
    .from("cotizaciones")
    .select("id, pedido_id")
    .eq("id", cotizacionId)
    .maybeSingle();

  if (!cotizacionActual) {
    redirect(`/cotizaciones?error=${encodeURIComponent("La cotización no existe.")}`);
  }
  if (cotizacionActual.pedido_id) {
    redirect(
      `/cotizaciones/${cotizacionId}?error=${encodeURIComponent("Esta cotización ya fue convertida a pedido — no se puede editar.")}`,
    );
  }

  const datos = await validarYArmarCotizacion(
    supabase,
    { empresaId, almacenId, preciosBloqueados },
    formData,
    redirectBase,
  );

  const { error: cotizacionError } = await supabase
    .from("cotizaciones")
    .update({
      cliente_id: datos.clienteId,
      prospecto_nombre: datos.clienteId ? null : datos.prospectoNombre,
      prospecto_ruc: datos.clienteId ? null : datos.prospectoRuc,
      prospecto_telefono: datos.clienteId ? null : datos.prospectoTelefono,
      prospecto_correo: datos.clienteId ? null : datos.prospectoCorreo,
      moneda: datos.moneda,
      oferta_valida_hasta: datos.ofertaValidaHasta,
      fecha_entrega: datos.fechaEntrega,
      lugar_entrega: datos.lugarEntrega,
      porcentaje_igv: datos.porcentajeIgv,
      subtotal: datos.subtotal,
      igv: datos.igv,
      total: datos.total,
    })
    .eq("id", cotizacionId);

  if (cotizacionError) {
    redirect(`${redirectBase}?error=${encodeURIComponent(cotizacionError.message)}`);
  }

  // Se reemplazan todas las líneas — más simple y seguro que intentar
  // calzar cuáles cambiaron, se agregaron o se quitaron una por una.
  await supabase.from("cotizacion_detalle").delete().eq("cotizacion_id", cotizacionId);

  const { error: detalleError } = await supabase.from("cotizacion_detalle").insert(
    datos.lineas.map((l) => ({
      producto_id: l.producto_id,
      cantidad: l.cantidad,
      precio_unitario: l.precio_unitario,
      unidad_medida_id: l.unidad_medida_id,
      subtotal: l.subtotal,
      cotizacion_id: cotizacionId,
    })),
  );

  if (detalleError) {
    redirect(`${redirectBase}?error=${encodeURIComponent(detalleError.message)}`);
  }

  revalidatePath("/cotizaciones");
  revalidatePath(`/cotizaciones/${cotizacionId}`);
  redirect(`/cotizaciones/${cotizacionId}`);
}

// Convierte una cotización en un Pedido real. Si el cliente era un
// prospecto sin registrar, primero lo registra como Cliente (usando el RUC
// como documento) — solo se puede convertir si el prospecto trae un
// RUC/DNI, ya que clientes.numero_documento es obligatorio; si no lo trae,
// se pide registrar el cliente manualmente antes de convertir.
export async function enviarAPedido(cotizacionId: string, formData: FormData) {
  const supabase = await createClient();
  const session = await requireComercial(supabase);
  const { userId, empresaId } = session;

  const almacenId = resolverAlmacenId(session, formData);
  if (!almacenId) {
    redirect(
      `/cotizaciones/${cotizacionId}/enviar-a-pedido?error=${encodeURIComponent("Selecciona el almacén/local para este pedido.")}`,
    );
  }

  const { data: cotizacion } = await supabase
    .from("cotizaciones")
    .select(
      "id, cliente_id, prospecto_nombre, prospecto_ruc, prospecto_telefono, prospecto_correo, moneda, total, pedido_id",
    )
    .eq("id", cotizacionId)
    .single();

  if (!cotizacion) redirect("/cotizaciones");

  if (cotizacion.pedido_id) {
    redirect(`/cotizaciones/${cotizacionId}`);
  }

  let clienteId = cotizacion.cliente_id;

  if (!clienteId) {
    if (!cotizacion.prospecto_ruc) {
      redirect(
        `/cotizaciones/${cotizacionId}?error=${encodeURIComponent("Este prospecto no tiene RUC/DNI — registra el cliente manualmente antes de convertir la cotización en pedido.")}`,
      );
    }

    const { data: clienteExistente } = await supabase
      .from("clientes")
      .select("id")
      .eq("empresa_id", empresaId)
      .eq("numero_documento", cotizacion.prospecto_ruc)
      .maybeSingle();

    if (clienteExistente) {
      clienteId = clienteExistente.id;
    } else {
      const { data: nuevoCliente, error: clienteError } = await supabase
        .from("clientes")
        .insert({
          empresa_id: empresaId,
          tipo_documento: cotizacion.prospecto_ruc!.length === 11 ? "RUC" : "DNI",
          numero_documento: cotizacion.prospecto_ruc,
          nombre: cotizacion.prospecto_nombre ?? "Cliente",
          telefono: cotizacion.prospecto_telefono,
          correo_electronico: cotizacion.prospecto_correo,
        })
        .select("id")
        .single();

      if (clienteError || !nuevoCliente) {
        redirect(
          `/cotizaciones/${cotizacionId}?error=${encodeURIComponent(clienteError?.message ?? "No se pudo registrar el cliente del prospecto.")}`,
        );
      }
      clienteId = nuevoCliente!.id;
    }
  }

  const { data: detalle } = await supabase
    .from("cotizacion_detalle")
    .select("producto_id, cantidad, precio_unitario, subtotal, unidad_medida_id")
    .eq("cotizacion_id", cotizacionId);

  if (!detalle || detalle.length === 0) {
    redirect(
      `/cotizaciones/${cotizacionId}?error=${encodeURIComponent("Esta cotización no tiene productos.")}`,
    );
  }

  // El pedido no tiene concepto de impuesto (a diferencia de la
  // cotización, que suma su 10.5% configurable) — su total es, como en
  // cualquier otro pedido del sistema, la suma de los subtotales de línea.
  const totalPedido =
    Math.round(detalle!.reduce((acc, d) => acc + d.subtotal, 0) * 100) / 100;

  const { data: pedido, error: pedidoError } = await supabase
    .from("pedidos")
    .insert({
      empresa_id: empresaId,
      cliente_id: clienteId,
      canal_pedido: "cotizacion",
      moneda: cotizacion.moneda,
      total: totalPedido,
      usuario_id: userId,
      almacen_id: almacenId,
    })
    .select("id")
    .single();

  if (pedidoError || !pedido) {
    redirect(
      `/cotizaciones/${cotizacionId}?error=${encodeURIComponent(pedidoError?.message ?? "No se pudo crear el pedido.")}`,
    );
  }

  const { error: detalleError } = await supabase.from("pedido_detalle").insert(
    detalle!.map((d) => ({
      pedido_id: pedido!.id,
      producto_id: d.producto_id,
      cantidad: d.cantidad,
      precio_unitario: d.precio_unitario,
      subtotal: d.subtotal,
      unidad_medida_id: d.unidad_medida_id,
    })),
  );

  if (detalleError) {
    redirect(`/cotizaciones/${cotizacionId}?error=${encodeURIComponent(detalleError.message)}`);
  }

  await supabase.from("cotizaciones").update({ pedido_id: pedido!.id }).eq("id", cotizacionId);

  revalidatePath("/cotizaciones");
  revalidatePath("/pedidos");
  revalidatePath(`/cotizaciones/${cotizacionId}`);
  redirect(`/pedidos/${pedido!.id}`);
}
