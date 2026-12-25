-- Si a un sabor se le dejó de controlar el stock (sin fila en stock_sabor), eliminar un pedido
-- viejo ya no falla: ese sabor se saltea y los demás se devuelven como siempre.
create or replace function public.devolver_sabores_pedido(p_empresa uuid, p_pedido uuid)
returns jsonb language plpgsql security definer set search_path = public as $fn$
declare m record; v_n int := 0; v_filas int;
begin
  perform pg_advisory_xact_lock(hashtextextended('sabor:' || p_pedido::text, 0));
  if not exists (select 1 from public.stock_sabor_movimientos where pedido_id = p_pedido and empresa_id = p_empresa and motivo = 'venta') then
    return jsonb_build_object('estado', 'sin_efecto'); end if;
  if exists (select 1 from public.stock_sabor_movimientos where pedido_id = p_pedido and empresa_id = p_empresa and motivo = 'devolucion') then
    return jsonb_build_object('estado', 'ya_devuelto'); end if;
  for m in select * from public.stock_sabor_movimientos where pedido_id = p_pedido and empresa_id = p_empresa and motivo = 'venta' order by opcion_id loop
    update public.stock_sabor set kg = kg + (-m.delta_kg), updated_at = now() where sucursal_id = m.sucursal_id and opcion_id = m.opcion_id;
    get diagnostics v_filas = row_count;
    if v_filas = 0 then continue; end if;  -- sabor sin control: no hay a dónde devolver
    insert into public.stock_sabor_movimientos (empresa_id, sucursal_id, opcion_id, delta_kg, motivo, pedido_id, detalle)
      values (m.empresa_id, m.sucursal_id, m.opcion_id, -m.delta_kg, 'devolucion', p_pedido, 'Devolución por eliminación del pedido');
    v_n := v_n + 1;
  end loop;
  return jsonb_build_object('estado', 'devuelto', 'movimientos', v_n);
end $fn$;
