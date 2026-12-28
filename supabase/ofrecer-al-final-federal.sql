-- Federal: pasa los 4 accesorios a productos «Ofrecer al final». Correr DESPUÉS de ofrecer-al-final.sql y del deploy.
-- Las opciones viejas no se borran: solo se ocultan (el canje por puntos del Cucurucho sigue igual).
begin;
with emp as (select 'ce000000-0000-0000-0000-000000000001'::uuid as id),
cat as (
  insert into categorias (empresa_id, nombre, orden)
  select emp.id, 'Extras', coalesce((select max(orden) from categorias c where c.empresa_id = emp.id), 0) + 1 from emp
  returning id, empresa_id
),
viejas as (
  select o.nombre, o.imagen_url, o.precio_adicional from opciones o, emp
  where o.empresa_id = emp.id and o.grupo_id = 'ca23bcdf-23f7-42e3-ad95-9e2b24af46d8' and o.visible_kiosk and o.activo and o.deleted_at is null
),
nuevos as (
  insert into productos (empresa_id, categoria_id, nombre, imagen_url, ofrecer_al_final)
  select cat.empresa_id, cat.id, v.nombre, v.imagen_url, true from cat, viejas v
  returning id, empresa_id, nombre, imagen_url
)
insert into presentaciones (producto_id, empresa_id, nombre, precio, permite_opciones, opciones_min, opciones_max, imagen_url)
select n.id, n.empresa_id, 'Unidad', v.precio_adicional, false, 0, 0, n.imagen_url from nuevos n join viejas v using (nombre);

update opciones set visible_kiosk = false
where empresa_id = 'ce000000-0000-0000-0000-000000000001' and grupo_id = 'ca23bcdf-23f7-42e3-ad95-9e2b24af46d8';
commit;

-- Para revertir: volver visible_kiosk = true en esas opciones y apagar los 4 productos (activo = false).
