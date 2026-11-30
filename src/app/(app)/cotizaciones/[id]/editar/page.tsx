import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { notFound } from "next/navigation";
import { createClient } from "@/utils/supabase/server";
import { requireComercial } from "@/utils/supabase/session";
import { hoyLima } from "@/lib/fecha";
import CotizacionForm from "@/components/CotizacionForm";
import { updateCotizacion } from "../../actions";

export default async function EditarCotizacionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { id } = await params;
  const { error } = await searchParams;

  const supabase = await createClient();
  const { almacenId, preciosBloqueados } = await requireComercial(supabase);

  const [
    { data: cotizacion },
    { data: detalle },
    { data: clientes },
    { data: productos },
    { data: unidadesMedida },
  ] = await Promise.all([
    supabase
      .from("cotizaciones")
      .select(
        "id, pedido_id, cliente_id, prospecto_nombre, prospecto_ruc, prospecto_telefono, prospecto_correo, moneda, oferta_valida_hasta, fecha_entrega, lugar_entrega, porcentaje_igv",
      )
      .eq("id", id)
      .maybeSingle(),
    supabase
      .from("cotizacion_detalle")
      .select("producto_id, cantidad, precio_unitario, unidad_medida_id")
      .eq("cotizacion_id", id),
    supabase.from("clientes").select("id, nombre").eq("activo", true).order("nombre"),
    supabase
      .from("productos")
      .select("id, nombre, unidad_medida_id, unidad_venta_defecto_id, precio_editable")
      .eq("activo", true)
      .order("nombre"),
    supabase
      .from("unidades_medida")
      .select("id, descripcion, cantidad")
      .eq("activo", true)
      .order("descripcion"),
  ]);

  if (!cotizacion) notFound();

  if (cotizacion.pedido_id) {
    return (
      <div className="p-8">
        <div className="mx-auto max-w-2xl">
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-700">
            Esta cotización ya fue convertida a pedido — no se puede editar.
          </p>
          <Link
            href={`/cotizaciones/${id}`}
            className="mt-4 inline-flex items-center gap-1.5 text-sm font-medium text-gray-600 hover:underline"
          >
            <ArrowLeft size={16} />
            Volver a la cotización
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="p-8">
      <div className="mx-auto max-w-4xl">
        <div className="mb-6 flex items-center justify-between">
          <h1 className="text-2xl font-semibold text-gray-900">Editar cotización</h1>
          <Link
            href={`/cotizaciones/${id}`}
            className="flex items-center gap-1.5 text-sm font-medium text-gray-600 hover:underline"
          >
            <ArrowLeft size={16} />
            Volver a la cotización
          </Link>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-8 shadow-sm">
          <CotizacionForm
            action={updateCotizacion.bind(null, id)}
            error={error}
            clientes={clientes ?? []}
            productos={productos ?? []}
            unidadesMedida={unidadesMedida ?? []}
            porcentajeIgv={cotizacion.porcentaje_igv}
            hoy={hoyLima()}
            preciosBloqueados={preciosBloqueados}
            almacenId={almacenId}
            submitLabel="Guardar cambios"
            submitPendingLabel="Guardando..."
            valoresIniciales={{
              tipoCliente: cotizacion.cliente_id ? "registrado" : "prospecto",
              clienteId: cotizacion.cliente_id ?? "",
              prospectoNombre: cotizacion.prospecto_nombre ?? "",
              prospectoRuc: cotizacion.prospecto_ruc ?? "",
              prospectoTelefono: cotizacion.prospecto_telefono ?? "",
              prospectoCorreo: cotizacion.prospecto_correo ?? "",
              moneda: cotizacion.moneda,
              ofertaValidaHasta: cotizacion.oferta_valida_hasta ?? hoyLima(),
              fechaEntrega: cotizacion.fecha_entrega ?? hoyLima(),
              lugarEntrega: cotizacion.lugar_entrega ?? "",
              lineas: (detalle ?? []).map((d) => ({
                productoId: d.producto_id,
                cantidad: d.cantidad,
                precioUnitario: d.precio_unitario,
                unidadMedidaId: d.unidad_medida_id ?? "",
              })),
            }}
          />
        </div>
      </div>
    </div>
  );
}
