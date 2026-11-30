-- Editar una cotización (nueva función) reemplaza sus líneas: borra las
-- que tenía y vuelve a insertar las que quedaron en el formulario, igual
-- patrón que ya usa comprobante_libre_detalle. Pero cotizacion_detalle
-- nunca tuvo permiso de borrado — ni GRANT a nivel de Postgres ni policy
-- de RLS — porque hasta ahora solo se insertaba una vez al crear y nunca
-- se tocaba de nuevo.

grant delete on public.cotizacion_detalle to authenticated;

create policy "cotizacion_detalle: delete" on public.cotizacion_detalle
  for delete using (
    exists (
      select 1 from public.cotizaciones c
      where c.id = cotizacion_detalle.cotizacion_id
        and c.empresa_id = public.current_empresa_id()
        and public.puede_ver_comercial()
    )
  );
