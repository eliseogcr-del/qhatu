import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/utils/supabase/admin";
import {
  validarAccesoIntegracion,
  empresaIdIntegracion,
  normalizarTexto,
  coincideTexto,
  esCodigoSeguro,
  error400,
  ERROR_500,
} from "@/lib/integraciones/atencion-ia";

type ProductoFila = {
  id: string;
  codigo_barra: string | null;
  codigo_proveedor: string | null;
  nombre: string;
  grupo: string | null;
  precio_digital: number;
  precio_venta_moneda: string;
  control_inventario: boolean;
  updated_at: string;
  unidades_medida: { descripcion: string } | null;
};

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

  const { codigos, texto, limite: limiteRaw } = body as Record<string, unknown>;

  if (codigos !== undefined && !Array.isArray(codigos)) {
    return error400('"codigos" debe ser un arreglo de texto.');
  }
  if (texto !== undefined && typeof texto !== "string") {
    return error400('"texto" debe ser texto.');
  }
  if ((!codigos || codigos.length === 0) && !texto) {
    return error400('Indica "codigos" o "texto".');
  }
  if (codigos && codigos.some((c) => typeof c !== "string" || !esCodigoSeguro(c))) {
    return error400('"codigos" solo admite letras, números, "-" y "_" (máx. 50 caracteres cada uno).');
  }

  const limite = limiteRaw === undefined ? 5 : Number(limiteRaw);
  if (!Number.isInteger(limite) || limite < 1 || limite > 10) {
    return error400('"limite" debe ser un entero entre 1 y 10.');
  }

  const supabase = createAdminClient();

  try {
    let query = supabase
      .from("productos")
      .select(
        "id, codigo_barra, codigo_proveedor, nombre, grupo, precio_digital, precio_venta_moneda, control_inventario, updated_at, unidades_medida(descripcion)",
      )
      .eq("empresa_id", empresaId)
      .eq("activo", true)
      .eq("es_promocion", false);

    const codigosValidos = (codigos as string[] | undefined) ?? [];
    if (codigosValidos.length > 0) {
      const listaEscapada = codigosValidos.map((c) => `"${c}"`).join(",");
      query = query.or(`codigo_barra.in.(${listaEscapada}),codigo_proveedor.in.(${listaEscapada})`);
    }

    // El filtrado por texto se hace en memoria (ver coincideTexto) — se
    // trae un universo acotado por ILIKE sobre la primera palabra como
    // primer filtro (para no traer TODO el catálogo activo a Node en
    // empresas con muchos productos) y de ahí se afina con tolerancia a
    // tildes/plural, que Postgres ILIKE no da por sí solo.
    const textoNormalizado = texto ? normalizarTexto(texto as string) : null;
    if (textoNormalizado) {
      const primeraPalabra = textoNormalizado.split(/\s+/)[0]?.slice(0, 4);
      if (primeraPalabra) query = query.ilike("nombre", `%${primeraPalabra}%`);
    }

    const { data, error } = await query.limit(200);
    if (error) throw error;

    let candidatos = (data ?? []) as unknown as ProductoFila[];
    if (textoNormalizado) {
      candidatos = candidatos.filter((p) => coincideTexto(normalizarTexto(p.nombre), textoNormalizado));
    }
    candidatos = candidatos.slice(0, limite);

    // Disponibilidad y precio de promoción vigente, en un par de
    // consultas aparte (una sola ida y vuelta para todos los candidatos,
    // no una por producto).
    const ids = candidatos.map((p) => p.id);
    const idsConControl = candidatos.filter((p) => p.control_inventario).map((p) => p.id);

    const [{ data: inventarioRaw }, { data: promosRaw }] = await Promise.all([
      idsConControl.length > 0
        ? supabase
            .from("inventario")
            .select("producto_id, stock_actual, almacenes!inner(activo)")
            .in("producto_id", idsConControl)
            .eq("almacenes.activo", true)
        : Promise.resolve({ data: [] as { producto_id: string; stock_actual: number }[] }),
      ids.length > 0
        ? supabase
            .from("productos")
            .select(
              "promocion_de_producto_id, promocion_cantidad_minima, promocion_cantidad_regalo, promocion_precio, promocion_inicio, promocion_fin",
            )
            .in("promocion_de_producto_id", ids)
            .eq("es_promocion", true)
            .eq("promocion_activa", true)
        : Promise.resolve({ data: [] as Record<string, unknown>[] }),
    ]);

    const stockPorProducto = new Map<string, number>();
    for (const fila of inventarioRaw ?? []) {
      stockPorProducto.set(
        fila.producto_id,
        (stockPorProducto.get(fila.producto_id) ?? 0) + Number(fila.stock_actual),
      );
    }

    const ahora = Date.now();
    const promoPorProducto = new Map<
      string,
      { cantidadMinima: number; cantidadRegalo: number; precio: number }
    >();
    for (const promo of (promosRaw ?? []) as {
      promocion_de_producto_id: string;
      promocion_cantidad_minima: number;
      promocion_cantidad_regalo: number;
      promocion_precio: number;
      promocion_inicio: string | null;
      promocion_fin: string | null;
    }[]) {
      const inicioOk = !promo.promocion_inicio || new Date(promo.promocion_inicio).getTime() <= ahora;
      const finOk = !promo.promocion_fin || new Date(promo.promocion_fin).getTime() >= ahora;
      if (inicioOk && finOk) {
        promoPorProducto.set(promo.promocion_de_producto_id, {
          cantidadMinima: Number(promo.promocion_cantidad_minima),
          cantidadRegalo: Number(promo.promocion_cantidad_regalo),
          precio: Number(promo.promocion_precio),
        });
      }
    }

    const productos = candidatos.map((p) => {
      const disponible = p.control_inventario ? (stockPorProducto.get(p.id) ?? 0) > 0 : true;

      const promo = promoPorProducto.get(p.id);
      // Precio promedio por unidad si se compra justo la cantidad mínima
      // que exige la promoción y se recibe el regalo junto — es una
      // interpretación de "precio promocional" para una promo que en
      // realidad es "lleva X y llévate Y gratis", no un simple descuento
      // por unidad.
      const precioPromocional = promo
        ? Math.round(
            ((p.precio_digital * promo.cantidadMinima + promo.precio * promo.cantidadRegalo) /
              (promo.cantidadMinima + promo.cantidadRegalo)) *
              100,
          ) / 100
        : null;

      return {
        codigo: p.codigo_barra || p.codigo_proveedor || null,
        nombre: p.nombre,
        categoria: p.grupo || null,
        unidad: p.unidades_medida?.descripcion ?? null,
        precio: p.precio_digital,
        precioPromocional,
        moneda: p.precio_venta_moneda,
        disponible,
        actualizadoEn: p.updated_at,
      };
    });

    return NextResponse.json({ productos });
  } catch {
    return ERROR_500();
  }
}
