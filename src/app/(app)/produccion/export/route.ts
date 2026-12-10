import { NextResponse, type NextRequest } from "next/server";
import { formatFechaHora, inicioDiaLima, finDiaLima } from "@/lib/fecha";
import { createClient } from "@/utils/supabase/server";
import { buildExcelText } from "@/lib/csv";

const HEADERS = ["Fecha", "Producto", "Cantidad", "Almacén", "Usuario responsable", "Nota"];

export async function GET(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return new NextResponse("No autorizado", { status: 401 });
  }

  const params = request.nextUrl.searchParams;
  const desde = params.get("desde");
  const hasta = params.get("hasta");
  const productoId = params.get("producto_id");

  let query = supabase
    .from("producciones")
    .select(
      "fecha, nota, almacenes(nombre), usuarios(nombre), produccion_detalle(cantidad, producto_id, productos(nombre))",
    )
    .order("fecha", { ascending: false });

  if (desde) query = query.gte("fecha", inicioDiaLima(desde));
  if (hasta) query = query.lte("fecha", finDiaLima(hasta));

  const { data: producciones } = await query;

  // Mismo criterio que la pantalla: una fila por línea de producción
  // (producto), no por lote completo — así cada producto exporta su
  // propia fecha/cantidad/almacén, y el filtro de producto se aplica acá
  // en vez de en la consulta (una producción puede tener varios productos
  // a la vez, y los demás no deben desaparecer solo por el filtro).
  const rows = (producciones ?? []).flatMap((p) => {
    const almacen = p.almacenes as unknown as { nombre: string } | null;
    const usuario = p.usuarios as unknown as { nombre: string | null } | null;
    const lineas = p.produccion_detalle as unknown as {
      cantidad: number;
      producto_id: string;
      productos: { nombre: string } | null;
    }[];

    return lineas
      .filter((l) => !productoId || l.producto_id === productoId)
      .map((l) => [
        formatFechaHora(p.fecha),
        l.productos?.nombre ?? "—",
        l.cantidad,
        almacen?.nombre ?? "—",
        usuario?.nombre ?? "—",
        p.nota ?? "—",
      ]);
  });

  const body = buildExcelText(HEADERS, rows);

  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-16le",
      "Content-Disposition": 'attachment; filename="produccion.csv"',
    },
  });
}
