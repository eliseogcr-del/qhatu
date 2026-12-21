-- Mismo bug que 20260921020000_pedidos_insert_logistica.sql, pero en
-- pedido_detalle/pedido_adjuntos: cuando se agregó el rol logística
-- (20260813000000) se amplió el SELECT de estas dos tablas con
-- puede_ver_todos_almacenes(), pero el INSERT (y el DELETE de
-- pedido_detalle, agregado después en 20260830000000) se quedaron
-- referenciando solo es_admin() + almacen_id = current_almacen_id().
--
-- Como logística no tiene almacen_id fijo (current_almacen_id() es
-- null) y es_admin() es false para su rol, cualquier insert en
-- pedido_detalle/pedido_adjuntos hecho por un pedido que logística sí
-- puede ver (otro almacén) violaba esta policy — p.ej. "Enviar a
-- pedido" desde Cotizaciones: el pedido se crea bien (ya corregido en
-- 20260921020000) pero sus líneas en pedido_detalle no.

drop policy if exists "pedido_detalle: insert por almacen" on public.pedido_detalle;
create policy "pedido_detalle: insert por rol" on public.pedido_detalle
  for insert with check (
    exists (
      select 1 from public.pedidos p
      where p.id = pedido_detalle.pedido_id
        and p.empresa_id = public.current_empresa_id()
        and (public.puede_ver_todos_almacenes() or p.almacen_id = public.current_almacen_id())
    )
  );

drop policy if exists "pedido_detalle: delete por almacen" on public.pedido_detalle;
create policy "pedido_detalle: delete por rol" on public.pedido_detalle
  for delete using (
    exists (
      select 1 from public.pedidos p
      where p.id = pedido_detalle.pedido_id
        and p.empresa_id = public.current_empresa_id()
        and (public.puede_ver_todos_almacenes() or p.almacen_id = public.current_almacen_id())
    )
  );

drop policy if exists "pedido_adjuntos: insert por almacen" on public.pedido_adjuntos;
create policy "pedido_adjuntos: insert por rol" on public.pedido_adjuntos
  for insert with check (
    exists (
      select 1 from public.pedidos p
      where p.id = pedido_adjuntos.pedido_id
        and p.empresa_id = public.current_empresa_id()
        and (public.puede_ver_todos_almacenes() or p.almacen_id = public.current_almacen_id())
    )
  );
