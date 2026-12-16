// Cambio del medio de pago de un pedido (JC 16/12): la gente elige efectivo y
// transfiere, o elige transferencia y paga en efectivo. Caja corrige el medio
// real. Solo efectivo <-> transferencia (MP/débito/crédito no se tocan).
// Este módulo SOLO escribe el medio y su auditoría; la factura / nota de crédito
// las decide quien lo llama.
import type { Db } from '@/lib/pedidos/revision'

export type MedioCambiable = 'efectivo' | 'transferencia'
export const esMedioCambiable = (m: unknown): m is MedioCambiable => m === 'efectivo' || m === 'transferencia'

/**
 * Cambia metodo_pago de `actual` a `nuevo` de forma atómica (compare-and-set:
 * si otro cambio se adelantó, no hace nada y devuelve false). La auditoría
 * (medio original, operador, hora) va en un update APARTE y best-effort: si el
 * SQL de auditoría todavía no está aplicado, el cambio igual se hace.
 */
export async function aplicarMedioPago(
  supabase: Db, pedido_id: string, actual: MedioCambiable, nuevo: MedioCambiable,
  operador_id: string | null, extra: Record<string, unknown> = {},
): Promise<boolean> {
  const { data, error } = await supabase.from('pedidos')
    .update({ metodo_pago: nuevo, ...extra })
    .eq('id', pedido_id).eq('metodo_pago', actual).select('id')
  if (error || !Array.isArray(data) || data.length === 0) return false
  try {
    const { data: prev, error: e1 } = await supabase.from('pedidos').select('metodo_pago_original').eq('id', pedido_id).maybeSingle()
    if (e1) { console.error('[medio-pago] auditoría no disponible (¿falta el SQL?):', e1.message); return true }
    const { error: e2 } = await supabase.from('pedidos').update({
      metodo_pago_original: (prev as { metodo_pago_original?: string | null } | null)?.metodo_pago_original ?? actual,
      metodo_pago_cambiado_por: operador_id || null,
      metodo_pago_cambiado_at: new Date().toISOString(),
    }).eq('id', pedido_id)
    if (e2) console.error('[medio-pago] no se pudo guardar la auditoría:', e2.message)
  } catch (e) { console.error('[medio-pago] auditoría excepción:', e) }
  return true
}
