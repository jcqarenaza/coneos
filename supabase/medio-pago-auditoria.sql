-- Cambio de medio de pago desde Caja (JC 16/12): auditoría de quién y cuándo.
-- Correr UNA vez en el SQL Editor de Supabase. Es idempotente y no toca datos.
-- El código funciona aunque este SQL todavía no esté aplicado (solo no guarda la auditoría).
ALTER TABLE public.pedidos ADD COLUMN IF NOT EXISTS metodo_pago_original text;
ALTER TABLE public.pedidos ADD COLUMN IF NOT EXISTS metodo_pago_cambiado_por uuid;
ALTER TABLE public.pedidos ADD COLUMN IF NOT EXISTS metodo_pago_cambiado_at timestamptz;

-- Verificación: debe devolver 3 filas
SELECT column_name, data_type FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'pedidos'
  AND column_name IN ('metodo_pago_original', 'metodo_pago_cambiado_por', 'metodo_pago_cambiado_at')
ORDER BY column_name;
