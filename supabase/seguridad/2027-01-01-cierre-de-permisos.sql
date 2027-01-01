-- Aplicado por tandas el 01/01/2027

-- ───── TANDA 1 arqueos ─────
begin;
set local lock_timeout = '3s';

drop policy arq_all  on public.arqueos_stock;
drop policy arqi_all on public.arqueo_items;

create policy arq_sel_admin on public.arqueos_stock for select to authenticated
  using (empresa_id = auth_empresa_id());

create policy arqi_sel_admin on public.arqueo_items for select to authenticated
  using (exists (select 1 from public.arqueos_stock a
                 where a.id = arqueo_id and a.empresa_id = auth_empresa_id()));

create policy arqi_upd_admin on public.arqueo_items for update to authenticated
  using (exists (select 1 from public.arqueos_stock a
                 where a.id = arqueo_id and a.empresa_id = auth_empresa_id()))
  with check (exists (select 1 from public.arqueos_stock a
                 where a.id = arqueo_id and a.empresa_id = auth_empresa_id()));

revoke all on public.arqueos_stock, public.arqueo_items from anon, authenticated;
grant select on public.arqueos_stock, public.arqueo_items to authenticated;
grant update (descartado) on public.arqueo_items to authenticated;
commit;

-- ───── TANDA 2 funciones ─────
begin;
revoke execute on function public.get_db_size()        from anon;
revoke execute on function public.get_table_stats()    from anon;
revoke execute on function public.trg_arqueo_item_rama() from public, anon, authenticated;
commit;

-- ───── TANDA 3 cierres_caja ─────
begin;
set local lock_timeout = '3s';
drop policy cierres_all on public.cierres_caja;
create policy cierres_sel_admin on public.cierres_caja for select to authenticated
  using (empresa_id = auth_empresa_id());
create policy cierres_ins_admin on public.cierres_caja for insert to authenticated
  with check (empresa_id = auth_empresa_id());
revoke all on public.cierres_caja from anon, authenticated;
grant select, insert on public.cierres_caja to authenticated;
commit;

-- ───── TANDA 4 storage ─────
begin;
drop policy storage_admin_insert on storage.objects;
drop policy storage_admin_update on storage.objects;
drop policy storage_admin_delete on storage.objects;
commit;
