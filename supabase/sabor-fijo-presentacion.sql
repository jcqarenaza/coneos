-- SABOR FIJO DE UNA PRESENTACIÓN (JC 18/12). Correr UNA vez en el SQL Editor de Supabase. Idempotente.
-- Sirve para presentaciones que no dejan elegir sabor pero SON de un sabor (ej. "Helado de Limón 1 Kg" de las promos):
-- el pedido guarda ese sabor, así descuenta kilos del sabor y aparece en "Opciones más pedidas".
-- El código funciona aunque este SQL todavía no esté aplicado (solo no guarda el sabor fijo).

ALTER TABLE public.presentaciones
  ADD COLUMN IF NOT EXISTS opcion_fija_id uuid REFERENCES public.opciones(id);

-- Federal: "Helado de Limón 1 Kg" (3e6247c8…) → sabor "Limón" (8a9b28d7…, grupo Frutales)
UPDATE public.presentaciones
   SET opcion_fija_id = '8a9b28d7-b339-4737-86da-de60fad27981'
 WHERE id = '3e6247c8-f0bf-4932-8405-decdb1710dac'
   AND empresa_id = 'ce000000-0000-0000-0000-000000000001';

-- Verificación: debe devolver 1 fila con sabor_fijo = Limón
SELECT pr.nombre AS presentacion, p.nombre AS producto, o.nombre AS sabor_fijo
  FROM public.presentaciones pr
  JOIN public.productos p ON p.id = pr.producto_id
  JOIN public.opciones o ON o.id = pr.opcion_fija_id;
