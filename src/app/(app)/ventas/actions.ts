"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/utils/supabase/server";
import { getEmpresaSession, resolverAlmacenId } from "@/utils/supabase/session";
import { registrarMovimientosKardex, validarStockDisponible } from "@/utils/supabase/kardex";
import { crearNotaVentaAutomatica, obtenerPorcentajeIgv } from "@/utils/supabase/comprobantes";
import { resolverPrecios, esAlmacenDigital } from "@/utils/supabase/precios";

export async function createVenta(formData: FormData) {
  const supabase = await createClient();
  const { userId, empresaId, preciosBloqueados, descuentoHabilitado } =
    await getEmpresaSession(supabase);

  const pedidoId = String(formData.get("pedido_id") ?? "");
  const moneda = String(formData.get("moneda") ?? "PEN");
  const tipoCambio = Number(formData.get("tipo_cambio_aplicado") || 1);

  if (!(tipoCambio > 0)) {
    redirect(
      `/ventas/nueva?pedido_id=${pedidoId}&error=${encodeURIComponent("El tipo de cambio debe ser mayor a 0.")}`,
    );
  }

  const detalleIds = formData.getAll("pedido_detalle_id[]").map(String);
  const cantidadesEntregadas = formData.getAll("cantidad_entregada[]").map(Number);
  const precios = formData.getAll("precio_unitario[]").map(Number);
  const motivos = formData.getAll("motivo[]").map(String);
  const tiposDevolucion = formData.getAll("tipo_devolucion[]").map(String);

  const [{ data: pedido, error: pedidoError }, { data: pedidoDetalle }] =
    await Promise.all([
      supabase
        .from("pedidos")
        .select("id, cliente_id, almacen_id")
        .eq("id", pedidoId)
        .single(),
      supabase
        .from("pedido_detalle")
        .select("id, producto_id, cantidad, unidad_medida_id, precio_unitario")
        .in("id", detalleIds),
    ]);

  if (pedidoError || !pedido) {
    redirect(
      `/ventas/nueva?error=${encodeURIComponent("El pedido seleccionado no existe.")}`,
    );
  }

  const unidadMedidaIdsPedido = [
    ...new Set((pedidoDetalle ?? []).map((d) => d.unidad_medida_id).filter(Boolean)),
  ];
  const { data: unidadesInfo } = await supabase
    .from("unidades_medida")
    .select("id, cantidad")
    .in("id", unidadMedidaIdsPedido as string[]);
  const factorPorUnidad = new Map(
    (unidadesInfo ?? []).map((u) => [u.id, u.cantidad as number]),
  );

  // El precio de la línea es el que ya quedó fijado en el pedido — nunca
  // se vuelve a pedir a mano al registrar la venta, esté o no bloqueado el
  // precio (bloquearlo solo afecta si se puede editar mientras se arma el
  // pedido, no si se puede alterar después al facturarlo).
  const bloqueado = preciosBloqueados;

  const lineas = detalleIds
    .map((detalleId, i) => {
      const original = pedidoDetalle?.find((d) => d.id === detalleId);
      if (!original) return null;

      const cantidadEntregada = cantidadesEntregadas[i] ?? 0;
      const precioUnitario = bloqueado ? original.precio_unitario : (precios[i] ?? 0);
      const factor = factorPorUnidad.get(original.unidad_medida_id as string) ?? 1;

      return {
        producto_id: original.producto_id as string,
        cantidad: original.cantidad as number,
        cantidad_entregada: cantidadEntregada,
        cantidad_entregada_base: Math.round(cantidadEntregada * factor * 100) / 100,
        precio_unitario: precioUnitario,
        subtotal: Math.round(cantidadEntregada * precioUnitario * 100) / 100,
        motivo: motivos[i] || null,
        tipo_devolucion: tiposDevolucion[i] || "otro",
        unidad_medida_id: original.unidad_medida_id as string | null,
        factor,
      };
    })
    .filter((l): l is NonNullable<typeof l> => l !== null);

  if (lineas.length === 0) {
    redirect(
      `/ventas/nueva?pedido_id=${pedidoId}&error=${encodeURIComponent("No hay líneas válidas para registrar la venta.")}`,
    );
  }

  if (lineas.some((l) => l.cantidad_entregada > 0 && !(l.precio_unitario > 0))) {
    redirect(
      `/ventas/nueva?pedido_id=${pedidoId}&error=${encodeURIComponent("Todo producto con cantidad entregada debe tener un precio unitario mayor a 0.")}`,
    );
  }

  const total = lineas.reduce((acc, l) => acc + l.subtotal, 0);

  const descuento = descuentoHabilitado ? Number(formData.get("descuento") || 0) : 0;
  if (!(descuento >= 0)) {
    redirect(
      `/ventas/nueva?pedido_id=${pedidoId}&error=${encodeURIComponent("El descuento no puede ser negativo.")}`,
    );
  }
  if (descuento > total) {
    redirect(
      `/ventas/nueva?pedido_id=${pedidoId}&error=${encodeURIComponent("El descuento no puede ser mayor al total de la venta.")}`,
    );
  }

  const { data: productosInfo } = await supabase
    .from("productos")
    .select("id, nombre, control_inventario")
    .in("id", [...new Set(lineas.map((l) => l.producto_id))]);

  const lineasControladas = lineas
    .filter((l) => productosInfo?.find((p) => p.id === l.producto_id)?.control_inventario)
    .map((l) => ({
      productoId: l.producto_id,
      productoNombre: productosInfo!.find((p) => p.id === l.producto_id)!.nombre,
      cantidad: l.cantidad_entregada_base,
    }));

  const errorStock = await validarStockDisponible(
    supabase,
    pedido.almacen_id,
    lineasControladas,
    "Realiza un traslado del producto desde el almacén principal a este almacén antes de registrar la venta.",
  );
  if (errorStock) {
    redirect(
      `/ventas/nueva?pedido_id=${pedidoId}&error=${encodeURIComponent(errorStock)}`,
    );
  }

  // Protección contra doble envío (mismo caso que Venta rápida: ver
  // comentario en createVentaRapida) — acá es más simple: un pedido nunca
  // debería terminar con dos ventas, así que basta con el pedido_id, sin
  // ventana de tiempo. Si ya tiene una, se asume que es el mismo envío
  // repetido y se redirige a esa venta en vez de crear otra.
  const { data: ventaExistenteDelPedido } = await supabase
    .from("ventas")
    .select("id")
    .eq("pedido_id", pedidoId)
    .maybeSingle();

  if (ventaExistenteDelPedido) {
    redirect(`/ventas/${ventaExistenteDelPedido.id}`);
  }

  const porcentajeIgv = await obtenerPorcentajeIgv(supabase, empresaId);

  const { data: venta, error: ventaError } = await supabase
    .from("ventas")
    .insert({
      empresa_id: empresaId,
      pedido_id: pedidoId,
      cliente_id: pedido.cliente_id,
      moneda,
      tipo_cambio_aplicado: tipoCambio,
      porcentaje_igv: porcentajeIgv,
      total,
      descuento,
      almacen_id: pedido.almacen_id,
    })
    .select("id")
    .single();

  if (ventaError || !venta) {
    redirect(
      `/ventas/nueva?pedido_id=${pedidoId}&error=${encodeURIComponent(ventaError?.message ?? "No se pudo registrar la venta.")}`,
    );
  }

  // Si el cliente adelantó algo mientras el pedido todavía no tenía
  // venta (cobranzas con pedido_id de este pedido y venta_id null, ver
  // registrarAnticipoPedido), ahora que la venta ya existe esos cobros
  // pasan a ser cobros normales de esta venta — sin esto, el anticipo se
  // quedaría huérfano y el saldo pendiente no lo contaría.
  await supabase
    .from("cobranzas")
    .update({ venta_id: venta.id })
    .eq("pedido_id", pedidoId)
    .is("venta_id", null);

  // Toda venta nace con su nota de venta (documento interno, numerado por
  // almacén) — nunca depende de que alguien la pida a mano. Si esto
  // fallara por algún motivo, la venta ya quedó guardada de todas formas.
  await crearNotaVentaAutomatica(supabase, {
    empresaId,
    userId,
    ventaId: venta.id,
    almacenId: pedido.almacen_id,
  });

  // Un solo insert masivo en vez de uno por línea.
  const { data: ventaDetalleRows } = await supabase
    .from("venta_detalle")
    .insert(
      lineas.map((l) => ({
        venta_id: venta.id,
        producto_id: l.producto_id,
        cantidad: l.cantidad,
        cantidad_entregada: l.cantidad_entregada,
        precio_unitario: l.precio_unitario,
        subtotal: l.subtotal,
        unidad_medida_id: l.unidad_medida_id,
      })),
    )
    .select("id");

  const devolucionRows: {
    venta_detalle_id: string;
    cantidad: number;
    motivo: string | null;
    tipo: string;
    usuario_id: string;
  }[] = [];
  const movimientosKardex: Parameters<typeof registrarMovimientosKardex>[3] = [];

  lineas.forEach((linea, i) => {
    const ventaDetalleId = ventaDetalleRows?.[i]?.id;
    if (!ventaDetalleId) return;

    const diferencia =
      Math.round((linea.cantidad - linea.cantidad_entregada) * 100) / 100;

    if (diferencia > 0) {
      devolucionRows.push({
        venta_detalle_id: ventaDetalleId,
        cantidad: diferencia,
        motivo: linea.motivo,
        tipo: linea.tipo_devolucion,
        usuario_id: userId,
      });
    }

    const llevaInventario = productosInfo?.find(
      (p) => p.id === linea.producto_id,
    )?.control_inventario;

    if (llevaInventario) {
      if (linea.cantidad_entregada > 0) {
        movimientosKardex.push({
          productoId: linea.producto_id,
          almacenId: pedido.almacen_id,
          tipoMovimiento: "venta",
          cantidad: -linea.cantidad_entregada_base,
          referenciaId: ventaDetalleId,
        });
      }
      if (diferencia > 0) {
        movimientosKardex.push({
          productoId: linea.producto_id,
          almacenId: pedido.almacen_id,
          tipoMovimiento: "merma",
          cantidad: -Math.round(diferencia * linea.factor * 100) / 100,
          referenciaId: ventaDetalleId,
        });
      }
    }
  });

  await Promise.all([
    devolucionRows.length > 0
      ? supabase.from("devoluciones").insert(devolucionRows)
      : Promise.resolve(),
    registrarMovimientosKardex(supabase, empresaId, userId, movimientosKardex),
    supabase.from("pedidos").update({ estado: "entregado" }).eq("id", pedidoId),
    // Amarra los anticipos sueltos del pedido (cobranzas sin venta_id) a la
    // venta recién generada. tipo_pago se mantiene en "anticipo": describe
    // cuándo se cobró (antes de la venta), no a qué venta quedó amarrado.
    supabase
      .from("cobranzas")
      .update({ venta_id: venta.id })
      .eq("pedido_id", pedidoId)
      .is("venta_id", null),
  ]);

  revalidatePath("/ventas");
  revalidatePath("/pedidos");
  revalidatePath("/cobranzas");
  revalidatePath("/inventario");
  revalidatePath("/kardex");
  revalidatePath(`/pedidos/${pedidoId}`);
  redirect(`/ventas/${venta.id}`);
}

// Venta sin pedido previo (ej. cliente que compra en el momento). Crea un
// pedido "directo" ya entregado por debajo para que el resto del sistema
// (saldo/cobros, reparto si hiciera falta) siga funcionando igual que con
// cualquier otro pedido — evita duplicar esa lógica para este caso.
export async function createVentaDirecta(formData: FormData) {
  const supabase = await createClient();
  const session = await getEmpresaSession(supabase);
  const { userId, empresaId } = session;

  const almacenId = resolverAlmacenId(session, formData);
  if (!almacenId) {
    redirect(
      `/ventas/directa?error=${encodeURIComponent("Selecciona el almacén/local para esta venta.")}`,
    );
  }

  const clienteId = String(formData.get("cliente_id") ?? "");
  const moneda = String(formData.get("moneda") ?? "PEN");
  const tipoCambio = Number(formData.get("tipo_cambio_aplicado") || 1);

  if (!(tipoCambio > 0)) {
    redirect(`/ventas/directa?error=${encodeURIComponent("El tipo de cambio debe ser mayor a 0.")}`);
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

  if (!clienteId || lineasConProducto.length === 0) {
    redirect(
      `/ventas/directa?error=${encodeURIComponent("Selecciona un cliente y agrega al menos un producto.")}`,
    );
  }

  const productoIdsUnicos = new Set(lineasConProducto.map((l) => l.producto_id));
  if (productoIdsUnicos.size !== lineasConProducto.length) {
    redirect(
      `/ventas/directa?error=${encodeURIComponent("Hay un producto repetido en la venta. Cada producto debe aparecer una sola vez.")}`,
    );
  }

  // Se adelanta esta consulta (antes solo traía control_inventario, más
  // abajo) porque una promoción se resuelve distinto: su cantidad y su
  // precio no vienen del formulario, se calculan acá.
  const { data: productosInfo } = await supabase
    .from("productos")
    .select(
      "id, nombre, control_inventario, es_promocion, promocion_de_producto_id, promocion_cantidad_minima, promocion_cantidad_regalo, promocion_precio",
    )
    .in("id", [...productoIdsUnicos]);

  // El cliente nunca decide la cantidad ni el precio de una promoción: el
  // precio es el configurado en la promoción y la cantidad se calcula del
  // lado del servidor a partir de lo que se vendió del producto atado —
  // floor(cantidad_atada / cantidad_mínima) multiplicado por la cantidad a
  // regalar (24 pizzas con mínima 12 y regalo 1 -> 2 gratis). Lo que venga
  // del formulario para esas dos columnas en una línea de promoción se
  // descarta.
  const lineasConPromoResuelta = lineasConProducto.map((l) => {
    const info = productosInfo?.find((p) => p.id === l.producto_id);
    if (!info?.es_promocion) return l;
    const lineaAtada = lineasConProducto.find(
      (o) => o.producto_id === info.promocion_de_producto_id,
    );
    const cantidadPromo = lineaAtada
      ? Math.floor(lineaAtada.cantidad / info.promocion_cantidad_minima) *
        info.promocion_cantidad_regalo
      : 0;
    return { ...l, cantidad: cantidadPromo, precio_unitario: info.promocion_precio };
  });

  if (
    lineasConPromoResuelta.some((l) => {
      const info = productosInfo?.find((p) => p.id === l.producto_id);
      if (info?.es_promocion) return !(l.cantidad > 0);
      return !(l.cantidad > 0) || !(l.precio_unitario > 0);
    })
  ) {
    redirect(
      `/ventas/directa?error=${encodeURIComponent(
        "Cada producto debe tener una cantidad y un precio unitario mayores a 0. Si una promoción no alcanza su cantidad mínima, quítala de la venta.",
      )}`,
    );
  }

  if (lineasConPromoResuelta.some((l) => !l.unidad_medida_id)) {
    redirect(
      `/ventas/directa?error=${encodeURIComponent("Selecciona la unidad de medida de cada producto.")}`,
    );
  }

  let lineasConPrecio = lineasConPromoResuelta;
  if (session.preciosBloqueados) {
    const digital = await esAlmacenDigital(supabase, almacenId);
    const precios = await resolverPrecios(supabase, {
      empresaId,
      clienteId,
      esDigital: digital,
      lineas: lineasConPromoResuelta.map((l) => ({
        productoId: l.producto_id,
        unidadMedidaId: l.unidad_medida_id,
      })),
    });
    lineasConPrecio = lineasConPromoResuelta.map((l) => ({
      ...l,
      precio_unitario: precios.get(l.producto_id) ?? l.precio_unitario,
    }));
  }
  // El precio de una promoción es el configurado en la promoción misma —
  // nunca lo que resuelva la lista de precios (que ni siquiera aplica:
  // precio_campo/precio_digital quedan en 0 para estas filas, ver
  // promociones/actions.ts).
  lineasConPrecio = lineasConPrecio.map((l) => {
    const info = productosInfo?.find((p) => p.id === l.producto_id);
    return info?.es_promocion ? { ...l, precio_unitario: info.promocion_precio } : l;
  });

  const { data: unidadesInfo } = await supabase
    .from("unidades_medida")
    .select("id, cantidad")
    .in("id", [...new Set(lineasConPrecio.map((l) => l.unidad_medida_id!))]);
  const factorPorUnidad = new Map(
    (unidadesInfo ?? []).map((u) => [u.id, u.cantidad as number]),
  );

  const lineas = lineasConPrecio.map((l) => ({
    ...l,
    subtotal: Math.round(l.cantidad * l.precio_unitario * 100) / 100,
    cantidad_base:
      Math.round(l.cantidad * (factorPorUnidad.get(l.unidad_medida_id!) ?? 1) * 100) / 100,
  }));

  const total = lineas.reduce((acc, l) => acc + l.subtotal, 0);
  const hoy = new Date().toISOString().slice(0, 10);

  const descuento = session.descuentoHabilitado ? Number(formData.get("descuento") || 0) : 0;
  if (!(descuento >= 0)) {
    redirect(`/ventas/directa?error=${encodeURIComponent("El descuento no puede ser negativo.")}`);
  }
  if (descuento > total) {
    redirect(
      `/ventas/directa?error=${encodeURIComponent("El descuento no puede ser mayor al total de la venta.")}`,
    );
  }

  // El consumo controlado se agrupa por producto: una promoción no tiene
  // stock propio (control_inventario siempre false), descuenta contra el
  // producto atado — así que su cantidad se suma ahí, junto con lo que ya
  // consume la línea normal de ese mismo producto.
  const consumoControlado = new Map<string, number>();
  lineas.forEach((l) => {
    const info = productosInfo?.find((p) => p.id === l.producto_id);
    if (!info) return;
    const productoControladoId = info.es_promocion
      ? info.promocion_de_producto_id
      : info.control_inventario
        ? info.id
        : null;
    if (!productoControladoId) return;
    const tiedInfo = info.es_promocion
      ? productosInfo?.find((p) => p.id === productoControladoId)
      : info;
    if (!tiedInfo?.control_inventario) return;
    consumoControlado.set(
      productoControladoId,
      (consumoControlado.get(productoControladoId) ?? 0) + l.cantidad_base,
    );
  });

  const lineasControladas = [...consumoControlado.entries()].map(([productoId, cantidad]) => ({
    productoId,
    productoNombre: productosInfo!.find((p) => p.id === productoId)!.nombre,
    cantidad,
  }));

  const errorStock = await validarStockDisponible(
    supabase,
    almacenId,
    lineasControladas,
    "Realiza un traslado del producto desde el almacén principal a este almacén antes de registrar la venta.",
  );
  if (errorStock) {
    redirect(`/ventas/directa?error=${encodeURIComponent(errorStock)}`);
  }

  // Protección contra doble envío (mismo caso que Venta rápida: ver
  // comentario en createVentaRapida) — si ya existe una venta del mismo
  // cliente, almacén y monto en los últimos 5 minutos, se asume que es el
  // mismo envío repetido y se redirige a esa venta en vez de crear otra.
  const haceCincoMinutosDirecta = new Date(Date.now() - 5 * 60_000).toISOString();
  const { data: ventaExistenteDirecta } = await supabase
    .from("ventas")
    .select("id")
    .eq("cliente_id", clienteId)
    .eq("almacen_id", almacenId)
    .eq("total", total)
    .gte("created_at", haceCincoMinutosDirecta)
    .limit(1)
    .maybeSingle();

  if (ventaExistenteDirecta) {
    redirect(`/ventas/${ventaExistenteDirecta.id}`);
  }

  const { data: pedido, error: pedidoError } = await supabase
    .from("pedidos")
    .insert({
      empresa_id: empresaId,
      cliente_id: clienteId,
      canal_pedido: "directo",
      fecha_entrega_requerida: hoy,
      estado: "entregado",
      moneda,
      total,
      usuario_id: userId,
      almacen_id: almacenId,
    })
    .select("id")
    .single();

  if (pedidoError || !pedido) {
    redirect(
      `/ventas/directa?error=${encodeURIComponent(pedidoError?.message ?? "No se pudo registrar la venta.")}`,
    );
  }

  const porcentajeIgv = await obtenerPorcentajeIgv(supabase, empresaId);

  const [, { data: venta, error: ventaError }] = await Promise.all([
    supabase.from("pedido_detalle").insert(
      lineas.map((l) => ({
        producto_id: l.producto_id,
        cantidad: l.cantidad,
        precio_unitario: l.precio_unitario,
        subtotal: l.subtotal,
        unidad_medida_id: l.unidad_medida_id,
        pedido_id: pedido.id,
      })),
    ),
    supabase
      .from("ventas")
      .insert({
        empresa_id: empresaId,
        pedido_id: pedido.id,
        cliente_id: clienteId,
        moneda,
        tipo_cambio_aplicado: tipoCambio,
        porcentaje_igv: porcentajeIgv,
        total,
        descuento,
        almacen_id: almacenId,
      })
      .select("id")
      .single(),
  ]);

  if (ventaError || !venta) {
    redirect(
      `/ventas/directa?error=${encodeURIComponent(ventaError?.message ?? "No se pudo registrar la venta.")}`,
    );
  }

  // Toda venta nace con su nota de venta (documento interno, numerado por
  // almacén) — nunca depende de que alguien la pida a mano.
  await crearNotaVentaAutomatica(supabase, {
    empresaId,
    userId,
    ventaId: venta.id,
    almacenId,
  });

  const { data: ventaDetalleRows } = await supabase
    .from("venta_detalle")
    .insert(
      lineas.map((l) => ({
        venta_id: venta.id,
        producto_id: l.producto_id,
        cantidad: l.cantidad,
        cantidad_entregada: l.cantidad,
        precio_unitario: l.precio_unitario,
        subtotal: l.subtotal,
        unidad_medida_id: l.unidad_medida_id,
      })),
    )
    .select("id");

  const movimientosKardex: Parameters<typeof registrarMovimientosKardex>[3] = [];
  lineas.forEach((linea, i) => {
    const ventaDetalleId = ventaDetalleRows?.[i]?.id;
    if (!ventaDetalleId) return;

    const info = productosInfo?.find((p) => p.id === linea.producto_id);

    // Una promoción no tiene stock propio: su salida de inventario se
    // registra contra el producto atado, no contra su propia fila.
    if (info?.es_promocion) {
      const tiedInfo = productosInfo?.find((p) => p.id === info.promocion_de_producto_id);
      if (tiedInfo?.control_inventario && linea.cantidad_base > 0) {
        movimientosKardex.push({
          productoId: info.promocion_de_producto_id!,
          almacenId,
          tipoMovimiento: "venta",
          cantidad: -linea.cantidad_base,
          referenciaId: ventaDetalleId,
        });
      }
      return;
    }

    if (info?.control_inventario) {
      movimientosKardex.push({
        productoId: linea.producto_id,
        almacenId,
        tipoMovimiento: "venta",
        cantidad: -linea.cantidad_base,
        referenciaId: ventaDetalleId,
      });
    }
  });

  await registrarMovimientosKardex(supabase, empresaId, userId, movimientosKardex);

  revalidatePath("/ventas");
  revalidatePath("/pedidos");
  revalidatePath("/inventario");
  revalidatePath("/kardex");
  redirect(`/ventas/${venta.id}`);
}

// Módulo aparte de createVentaDirecta, para la pantalla "Venta rápida"
// del vendedor de almacén móvil (VentaRapidaForm) — misma operación de
// fondo (pedido "directo" + venta + kardex), pero siempre en soles al
// contado y sin saltar al detalle: al terminar, vuelve a la misma
// pantalla lista para la siguiente venta. No comparte código con
// createVentaDirecta a propósito, para no arriesgar el flujo que ya usan
// admin/logística y el almacén digital.
export async function createVentaRapida(formData: FormData) {
  const supabase = await createClient();
  const session = await getEmpresaSession(supabase);
  const { userId, empresaId } = session;

  const almacenId = resolverAlmacenId(session, formData);
  if (!almacenId) {
    redirect(
      `/ventas/rapida?error=${encodeURIComponent("No se encontró tu almacén asignado.")}`,
    );
  }

  const moneda = "PEN";
  const tipoCambio = 1;
  const clienteId = String(formData.get("cliente_id") ?? "");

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

  if (!clienteId || lineasConProducto.length === 0) {
    redirect(
      `/ventas/rapida?error=${encodeURIComponent("Selecciona un cliente y agrega al menos un producto.")}`,
    );
  }

  const productoIdsUnicos = new Set(lineasConProducto.map((l) => l.producto_id));
  if (productoIdsUnicos.size !== lineasConProducto.length) {
    redirect(
      `/ventas/rapida?error=${encodeURIComponent("Hay un producto repetido en la venta. Cada producto debe aparecer una sola vez.")}`,
    );
  }

  // Se adelanta esta consulta (antes solo traía control_inventario, más
  // abajo) porque una promoción se resuelve distinto: su cantidad y su
  // precio no vienen del formulario, se calculan acá.
  const { data: productosInfo } = await supabase
    .from("productos")
    .select(
      "id, nombre, control_inventario, es_promocion, promocion_de_producto_id, promocion_cantidad_minima, promocion_cantidad_regalo, promocion_precio",
    )
    .in("id", [...productoIdsUnicos]);

  // El cliente nunca decide la cantidad ni el precio de una promoción: el
  // precio es el configurado en la promoción y la cantidad se calcula del
  // lado del servidor a partir de lo que se vendió del producto atado —
  // floor(cantidad_atada / cantidad_mínima) multiplicado por la cantidad a
  // regalar (24 pizzas con mínima 12 y regalo 1 -> 2 gratis). Lo que venga
  // del formulario para esas dos columnas en una línea de promoción se
  // descarta.
  const lineasConPromoResuelta = lineasConProducto.map((l) => {
    const info = productosInfo?.find((p) => p.id === l.producto_id);
    if (!info?.es_promocion) return l;
    const lineaAtada = lineasConProducto.find(
      (o) => o.producto_id === info.promocion_de_producto_id,
    );
    const cantidadPromo = lineaAtada
      ? Math.floor(lineaAtada.cantidad / info.promocion_cantidad_minima) *
        info.promocion_cantidad_regalo
      : 0;
    return { ...l, cantidad: cantidadPromo, precio_unitario: info.promocion_precio };
  });

  if (
    lineasConPromoResuelta.some((l) => {
      const info = productosInfo?.find((p) => p.id === l.producto_id);
      if (info?.es_promocion) return !(l.cantidad > 0);
      return !(l.cantidad > 0) || !(l.precio_unitario > 0);
    })
  ) {
    redirect(
      `/ventas/rapida?error=${encodeURIComponent(
        "Cada producto debe tener una cantidad y un precio unitario mayores a 0. Si una promoción no alcanza su cantidad mínima, quítala de la venta.",
      )}`,
    );
  }

  if (lineasConPromoResuelta.some((l) => !l.unidad_medida_id)) {
    redirect(
      `/ventas/rapida?error=${encodeURIComponent("Selecciona la unidad de medida de cada producto.")}`,
    );
  }

  let lineasConPrecio = lineasConPromoResuelta;
  if (session.preciosBloqueados) {
    const digital = await esAlmacenDigital(supabase, almacenId);
    const precios = await resolverPrecios(supabase, {
      empresaId,
      clienteId,
      esDigital: digital,
      lineas: lineasConPromoResuelta.map((l) => ({
        productoId: l.producto_id,
        unidadMedidaId: l.unidad_medida_id,
      })),
    });
    lineasConPrecio = lineasConPromoResuelta.map((l) => ({
      ...l,
      precio_unitario: precios.get(l.producto_id) ?? l.precio_unitario,
    }));
  }
  // El precio de una promoción es el configurado en la promoción misma —
  // nunca lo que resuelva la lista de precios (que ni siquiera aplica:
  // precio_campo/precio_digital quedan en 0 para estas filas, ver
  // promociones/actions.ts).
  lineasConPrecio = lineasConPrecio.map((l) => {
    const info = productosInfo?.find((p) => p.id === l.producto_id);
    return info?.es_promocion ? { ...l, precio_unitario: info.promocion_precio } : l;
  });

  const { data: unidadesInfo } = await supabase
    .from("unidades_medida")
    .select("id, cantidad")
    .in("id", [...new Set(lineasConPrecio.map((l) => l.unidad_medida_id!))]);
  const factorPorUnidad = new Map((unidadesInfo ?? []).map((u) => [u.id, u.cantidad as number]));

  const lineas = lineasConPrecio.map((l) => ({
    ...l,
    subtotal: Math.round(l.cantidad * l.precio_unitario * 100) / 100,
    cantidad_base:
      Math.round(l.cantidad * (factorPorUnidad.get(l.unidad_medida_id!) ?? 1) * 100) / 100,
  }));

  const total = lineas.reduce((acc, l) => acc + l.subtotal, 0);
  const hoy = new Date().toISOString().slice(0, 10);

  const descuento = session.descuentoHabilitado ? Number(formData.get("descuento") || 0) : 0;
  if (!(descuento >= 0)) {
    redirect(`/ventas/rapida?error=${encodeURIComponent("El descuento no puede ser negativo.")}`);
  }
  if (descuento > total) {
    redirect(
      `/ventas/rapida?error=${encodeURIComponent("El descuento no puede ser mayor al total de la venta.")}`,
    );
  }

  // El consumo controlado se agrupa por producto: una promoción no tiene
  // stock propio (control_inventario siempre false), descuenta contra el
  // producto atado — así que su cantidad se suma ahí, junto con lo que ya
  // consume la línea normal de ese mismo producto.
  const consumoControlado = new Map<string, number>();
  lineas.forEach((l) => {
    const info = productosInfo?.find((p) => p.id === l.producto_id);
    if (!info) return;
    const productoControladoId = info.es_promocion
      ? info.promocion_de_producto_id
      : info.control_inventario
        ? info.id
        : null;
    if (!productoControladoId) return;
    const tiedInfo = info.es_promocion
      ? productosInfo?.find((p) => p.id === productoControladoId)
      : info;
    if (!tiedInfo?.control_inventario) return;
    consumoControlado.set(
      productoControladoId,
      (consumoControlado.get(productoControladoId) ?? 0) + l.cantidad_base,
    );
  });

  const lineasControladas = [...consumoControlado.entries()].map(([productoId, cantidad]) => ({
    productoId,
    productoNombre: productosInfo!.find((p) => p.id === productoId)!.nombre,
    cantidad,
  }));

  const errorStock = await validarStockDisponible(
    supabase,
    almacenId,
    lineasControladas,
    "Realiza un traslado del producto desde el almacén principal a este almacén antes de registrar la venta.",
  );
  if (errorStock) {
    redirect(`/ventas/rapida?error=${encodeURIComponent(errorStock)}`);
  }

  // Protección contra doble envío: el vendedor de almacén móvil vende con
  // conexión inestable, parado en la calle, y esta pantalla a propósito se
  // queda lista para la siguiente venta en vez de navegar a otra — si la
  // respuesta tarda en volver (o la página se recarga) y se vuelve a tocar
  // "Guardar", no hay ninguna restricción única (como sí la hay en los
  // números de comprobante) que frene una segunda venta idéntica: entra
  // silenciosa, sin error. Caso real confirmado: dos ventas idénticas
  // (mismo cliente, mismas líneas, mismo total) separadas por 2 minutos
  // exactos — a la vendedora no le cargó la confirmación y, tras esperar,
  // volvió a tocar "Guardar" con el formulario todavía lleno. Una ventana
  // de pocos segundos no alcanza para cubrir eso. "ventas" no guarda
  // usuario_id (solo pedidos), así que el cruce es por almacén+cliente+
  // monto — ese almacén es fijo para un vendedor, así que ya acota a lo
  // que esa persona puede vender. Si ya existe una venta con ese mismo
  // cruce en los últimos 5 minutos, se asume que es el mismo envío
  // repetido y no se vuelve a registrar — se redirige igual, como si
  // hubiera guardado.
  const haceCincoMinutos = new Date(Date.now() - 5 * 60_000).toISOString();
  const { data: ventasRecientes } = await supabase
    .from("ventas")
    .select("id")
    .eq("cliente_id", clienteId)
    .eq("almacen_id", almacenId)
    .eq("total", total)
    .gte("created_at", haceCincoMinutos)
    .limit(1);

  if (ventasRecientes && ventasRecientes.length > 0) {
    redirect("/ventas/rapida?guardado=1");
  }

  const { data: pedido, error: pedidoError } = await supabase
    .from("pedidos")
    .insert({
      empresa_id: empresaId,
      cliente_id: clienteId,
      canal_pedido: "directo",
      fecha_entrega_requerida: hoy,
      estado: "entregado",
      moneda,
      total,
      usuario_id: userId,
      almacen_id: almacenId,
    })
    .select("id")
    .single();

  if (pedidoError || !pedido) {
    redirect(
      `/ventas/rapida?error=${encodeURIComponent(pedidoError?.message ?? "No se pudo registrar la venta.")}`,
    );
  }

  const porcentajeIgv = await obtenerPorcentajeIgv(supabase, empresaId);

  const [, { data: venta, error: ventaError }] = await Promise.all([
    supabase.from("pedido_detalle").insert(
      lineas.map((l) => ({
        producto_id: l.producto_id,
        cantidad: l.cantidad,
        precio_unitario: l.precio_unitario,
        subtotal: l.subtotal,
        unidad_medida_id: l.unidad_medida_id,
        pedido_id: pedido.id,
      })),
    ),
    supabase
      .from("ventas")
      .insert({
        empresa_id: empresaId,
        pedido_id: pedido.id,
        cliente_id: clienteId,
        moneda,
        tipo_cambio_aplicado: tipoCambio,
        porcentaje_igv: porcentajeIgv,
        total,
        descuento,
        almacen_id: almacenId,
      })
      .select("id")
      .single(),
  ]);

  if (ventaError || !venta) {
    redirect(
      `/ventas/rapida?error=${encodeURIComponent(ventaError?.message ?? "No se pudo registrar la venta.")}`,
    );
  }

  await crearNotaVentaAutomatica(supabase, {
    empresaId,
    userId,
    ventaId: venta.id,
    almacenId,
  });

  const { data: ventaDetalleRows } = await supabase
    .from("venta_detalle")
    .insert(
      lineas.map((l) => ({
        venta_id: venta.id,
        producto_id: l.producto_id,
        cantidad: l.cantidad,
        cantidad_entregada: l.cantidad,
        precio_unitario: l.precio_unitario,
        subtotal: l.subtotal,
        unidad_medida_id: l.unidad_medida_id,
      })),
    )
    .select("id");

  const movimientosKardex: Parameters<typeof registrarMovimientosKardex>[3] = [];
  lineas.forEach((linea, i) => {
    const ventaDetalleId = ventaDetalleRows?.[i]?.id;
    if (!ventaDetalleId) return;

    const info = productosInfo?.find((p) => p.id === linea.producto_id);

    // Una promoción no tiene stock propio: su salida de inventario se
    // registra contra el producto atado, no contra su propia fila.
    if (info?.es_promocion) {
      const tiedInfo = productosInfo?.find((p) => p.id === info.promocion_de_producto_id);
      if (tiedInfo?.control_inventario && linea.cantidad_base > 0) {
        movimientosKardex.push({
          productoId: info.promocion_de_producto_id!,
          almacenId,
          tipoMovimiento: "venta",
          cantidad: -linea.cantidad_base,
          referenciaId: ventaDetalleId,
        });
      }
      return;
    }

    if (info?.control_inventario) {
      movimientosKardex.push({
        productoId: linea.producto_id,
        almacenId,
        tipoMovimiento: "venta",
        cantidad: -linea.cantidad_base,
        referenciaId: ventaDetalleId,
      });
    }
  });

  await registrarMovimientosKardex(supabase, empresaId, userId, movimientosKardex);

  revalidatePath("/ventas");
  revalidatePath("/pedidos");
  revalidatePath("/inventario");
  revalidatePath("/kardex");
  redirect("/ventas/rapida?guardado=1");
}
