-- Pedidos no tiene ningún número correlativo legible (a diferencia de
-- comprobantes/cotizaciones), solo el uuid interno. Para que un sistema
-- externo (el bot de atención por WhatsApp, vía
-- /api/integraciones/atencion-ia/pedidos/estado) pueda ubicar un pedido
-- por un código corto (los primeros 8 caracteres del uuid en mayúsculas —
-- mismo criterio ya usado como "Código venta" en otra parte de la app),
-- hace falta comparar sobre el uuid casteado a texto. La API REST de
-- PostgREST no permite un ILIKE/substring directo sobre una columna uuid
-- (requiere el cast), así que se resuelve con una función.
--
-- Se llama desde un cliente con service_role (se salta RLS por completo),
-- así que no hace falta exponerla a "authenticated" — nadie más la usa.

create or replace function public.buscar_pedido_por_codigo(p_empresa_id uuid, p_codigo text)
returns table (id uuid, estado text, fecha_entrega_requerida date, cliente_telefono text)
language sql
stable
as $$
  select p.id, p.estado, p.fecha_entrega_requerida, c.telefono
  from public.pedidos p
  join public.clientes c on c.id = p.cliente_id
  where p.empresa_id = p_empresa_id
    and upper(left(p.id::text, 8)) = upper(p_codigo)
  limit 1
$$;

grant execute on function public.buscar_pedido_por_codigo(uuid, text) to service_role;
