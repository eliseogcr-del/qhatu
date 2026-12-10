import Link from "next/link";
import { formatFechaHora, hoyLima, inicioDiaLima, finDiaLima } from "@/lib/fecha";
import { Plus, Pencil, FileDown } from "lucide-react";
import { createClient } from "@/utils/supabase/server";
import { requireProduccionOAdmin } from "@/utils/supabase/session";
import ProduccionFiltroForm from "@/components/ProduccionFiltroForm";
import ResultadosCount from "@/components/ResultadosCount";
import ExportLinkButton from "@/components/ExportLinkButton";

export default async function ProduccionPage({
  searchParams,
}: {
  searchParams: Promise<{ desde?: string; hasta?: string; producto_id?: string }>;
}) {
  const { desde, hasta, producto_id: productoId } = await searchParams;
  const supabase = await createClient();
  await requireProduccionOAdmin(supabase);

  // Sin parámetros en la URL (primera carga) se muestra el día de hoy por
  // defecto. Si el usuario borra los campos de fecha y filtra, quedan como
  // string vacío (presentes pero sin valor) y ahí sí se ve todo.
  const hoy = hoyLima();
  const desdeEfectivo = desde === undefined ? hoy : desde;
  const hastaEfectivo = hasta === undefined ? hoy : hasta;

  const { data: productos } = await supabase
    .from("productos")
    .select("id, nombre")
    .eq("activo", true)
    .order("nombre");

  let query = supabase
    .from("producciones")
    .select(
      "id, fecha, nota, almacenes(nombre), usuarios(nombre), produccion_detalle(id, cantidad, producto_id, productos(nombre))",
    )
    .order("fecha", { ascending: false })
    .limit(100);

  if (desdeEfectivo) query = query.gte("fecha", inicioDiaLima(desdeEfectivo));
  if (hastaEfectivo) query = query.lte("fecha", finDiaLima(hastaEfectivo));

  const { data: producciones, error } = await query;

  const hayFiltros = !!(desde !== undefined || hasta !== undefined || productoId);

  // Se manda a "editar" para que "Volver al listado" regrese exactamente
  // a esta URL (con filtros) en vez de reiniciarlos.
  const volverParams = new URLSearchParams();
  if (desde !== undefined) volverParams.set("desde", desde);
  if (hasta !== undefined) volverParams.set("hasta", hasta);
  if (productoId) volverParams.set("producto_id", productoId);
  const volverQs = volverParams.toString();
  const volverUrl = `/produccion${volverQs ? `?${volverQs}` : ""}`;

  const filas = (producciones ?? []).flatMap((p) => {
    const almacen = p.almacenes as unknown as { nombre: string } | null;
    const usuario = p.usuarios as unknown as { nombre: string | null } | null;
    const lineas = p.produccion_detalle as unknown as {
      id: string;
      cantidad: number;
      producto_id: string;
      productos: { nombre: string } | null;
    }[];

    return lineas
      .filter((l) => !productoId || l.producto_id === productoId)
      .map((l) => ({
        id: l.id,
        produccionId: p.id,
        fecha: p.fecha,
        almacenNombre: almacen?.nombre ?? "—",
        productoNombre: l.productos?.nombre ?? "—",
        cantidad: l.cantidad,
        usuarioNombre: usuario?.nombre ?? "—",
        nota: p.nota,
      }));
  });

  // Solo tiene sentido sumar cantidades cuando está filtrado a un único
  // producto — igual que en el reporte de Productos vendidos.
  const productoFiltrado = productoId
    ? (productos ?? []).find((p) => p.id === productoId)
    : null;
  const totalCantidad = filas.reduce((acc, f) => acc + f.cantidad, 0);


  return (
    <div className="p-8">
      <div className="mx-auto max-w-5xl">
        <div className="mb-6 flex items-center justify-between">
          <h1 className="text-2xl font-semibold text-gray-900">Producción</h1>
          <div className="flex items-center gap-3">
            <ExportLinkButton
              href={`/produccion/export${volverQs ? `?${volverQs}` : ""}`}
              icon={<FileDown size={16} />}
            >
              Exportar a Excel
            </ExportLinkButton>
            <Link
              href="/produccion/nuevo"
              className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700"
            >
              <Plus size={16} />
              Nueva producción
            </Link>
          </div>
        </div>
        <p className="mb-6 text-sm text-gray-500">
          Productos que la empresa elabora en su propio almacén (suma
          directo al inventario, con su movimiento de kardex).
        </p>

        <ProduccionFiltroForm
          desde={desdeEfectivo}
          hasta={hastaEfectivo}
          productoId={productoId ?? ""}
          productos={productos ?? []}
          hayFiltros={hayFiltros}
        />

        {error && (
          <p className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            {error.message}
          </p>
        )}

        <ResultadosCount count={filas.length} />

        {productoFiltrado && (
          <p className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
            Cantidad total producida de{" "}
            <span className="font-semibold">{productoFiltrado.nombre}</span>:{" "}
            <span className="font-semibold">{totalCantidad}</span>
          </p>
        )}

        <div className="max-h-[70vh] overflow-auto rounded-xl border border-gray-200 bg-white shadow-sm">
          <table className="w-full text-left text-sm">
            <thead className="border-b-2 border-sky-200 bg-sky-50 text-gray-700 sticky top-0 z-10">
              <tr>
                <th className="px-4 py-3 font-bold">Fecha</th>
                <th className="px-4 py-3 font-bold">Producto</th>
                <th className="px-4 py-3 font-bold">Cantidad</th>
                <th className="px-4 py-3 font-bold">Almacén</th>
                <th className="px-4 py-3 font-bold">Usuario responsable</th>
                <th className="px-4 py-3 font-bold">Nota</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {filas.map((f) => (
                <tr key={f.id} className="border-b-2 border-gray-200 last:border-0">
                  <td className="px-4 py-3 text-gray-600">{formatFechaHora(f.fecha)}</td>
                  <td className="px-4 py-3 font-medium text-gray-900">{f.productoNombre}</td>
                  <td className="px-4 py-3 text-gray-600">{f.cantidad}</td>
                  <td className="px-4 py-3 text-gray-600">{f.almacenNombre}</td>
                  <td className="px-4 py-3 text-gray-600">{f.usuarioNombre}</td>
                  <td className="px-4 py-3 text-gray-600">{f.nota ?? "—"}</td>
                  <td className="px-4 py-3 text-right">
                    <Link
                      href={`/produccion/${f.produccionId}/editar?volver=${encodeURIComponent(volverUrl)}`}
                      className="flex items-center justify-end gap-1 text-sm font-medium text-gray-600 hover:underline"
                    >
                      <Pencil size={14} />
                      Editar
                    </Link>
                  </td>
                </tr>
              ))}
              {filas.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-gray-400">
                    {hayFiltros
                      ? "Ninguna producción coincide con los filtros."
                      : "Aún no hay producción registrada."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
