-- El porcentaje de IGV es uno solo, configurable (configuracion_facturacion.
-- porcentaje_igv), y cuando cambie (ej. de 10.5% a 15% el 01/01/2027) debe
-- seguir aplicando el valor que regía en el momento de cada venta/
-- comprobante — nunca el valor "actual" al momento de verlo o exportarlo.
--
-- Cotizaciones ya resuelve esto guardando su propio porcentaje_igv por fila
-- (20260823000000). Ventas y los comprobantes libres (anticipo/saldo) no lo
-- hacían: la Nota de venta (reimpresión) y el Exportar a Excel de
-- Comprobantes recalculaban la base imponible/IGV con la tasa EN VIGENCIA
-- al momento de abrir la pantalla, no con la que realmente aplicó esa
-- venta — un cambio de tasa futuro rompería silenciosamente el desglose de
-- todo lo emitido antes del cambio (el total cobrado no se altera, solo el
-- desglose base/IGV que se muestra).

alter table public.ventas
  add column porcentaje_igv numeric(5, 2) not null default 10.5;

-- Nullable: solo lo usan los comprobantes libres (origen='libre'), para que
-- una "Factura Saldo" que regulariza un "Anticipo" ya emitido lea la tasa
-- real de ESE anticipo en vez de la tasa vigente al momento del saldo. Los
-- comprobantes que sí nacen de una venta (factura/boleta/NC/nota de venta)
-- siguen resolviendo su tasa a través de ventas.porcentaje_igv.
alter table public.comprobantes
  add column porcentaje_igv numeric(5, 2);
