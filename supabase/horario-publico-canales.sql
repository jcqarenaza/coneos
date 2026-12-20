-- Horario que ve el cliente en la app de pedidos, por canal (texto libre, opcional).
-- Es distinto de "horarios" (franjas en que se TOMAN pedidos): acá el negocio escribe,
-- por ejemplo, "Repartimos de 12 a 17 y de 20 a 01 hs".
-- Correr a mano en Supabase SQL Editor. No toca datos existentes.
-- Reversión: ALTER TABLE delivery_config DROP COLUMN horario_publico; ALTER TABLE takeaway_config DROP COLUMN horario_publico;

ALTER TABLE delivery_config ADD COLUMN IF NOT EXISTS horario_publico text;
ALTER TABLE takeaway_config ADD COLUMN IF NOT EXISTS horario_publico text;

-- Verificación
SELECT table_name, column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public' AND column_name = 'horario_publico'
ORDER BY table_name;
