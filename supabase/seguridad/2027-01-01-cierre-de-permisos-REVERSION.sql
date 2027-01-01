-- Vuelta atras: correr SOLO la tanda que haga falta

-- ───── TANDA 1 arqueos ─────
begin;
drop policy if exists arq_sel_admin  on public.arqueos_stock;
drop policy if exists arqi_sel_admin on public.arqueo_items;
drop policy if exists arqi_upd_admin on public.arqueo_items;
create policy arq_all  on public.arqueos_stock for all to public using (true) with check (true);
create policy arqi_all on public.arqueo_items  for all to public using (true) with check (true);
revoke all on public.arqueos_stock, public.arqueo_items from anon, authenticated;
grant select, insert, update, delete, maintain
  on public.arqueos_stock, public.arqueo_items to anon, authenticated;
commit;

-- ───── TANDA 2 funciones ─────
grant execute on function public.get_db_size()          to anon;
grant execute on function public.get_table_stats()      to anon;
grant execute on function public.trg_arqueo_item_rama() to public, anon, authenticated;

-- ───── TANDA 3 cierres_caja ─────
begin;
drop policy if exists cierres_sel_admin on public.cierres_caja;
drop policy if exists cierres_ins_admin on public.cierres_caja;
create policy cierres_all on public.cierres_caja for all to public using (true) with check (true);
revoke all on public.cierres_caja from anon, authenticated;
grant select, insert, update, delete, maintain on public.cierres_caja to anon, authenticated;
commit;

-- ───── TANDA 4 storage ─────
begin;
create policy storage_admin_insert on storage.objects for insert to authenticated
  with check (bucket_id = any (array['productos','logos','assets']));
create policy storage_admin_update on storage.objects for update to authenticated
  using (bucket_id = any (array['productos','logos','assets']))
  with check (bucket_id = any (array['productos','logos','assets']));
create policy storage_admin_delete on storage.objects for delete to authenticated
  using (bucket_id = any (array['productos','logos','assets']));
commit;
