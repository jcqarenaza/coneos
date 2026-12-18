// SABOR FIJO DE UNA PRESENTACIÓN (JC 18/12): "Helado de Limón 1 Kg" no deja elegir sabor, pero ES de Limón. Para que ese kilo
// cuente en el stock por sabor y en los reportes ("Opciones más pedidas"), se le guarda al ítem la opción fija
// (presentaciones.opcion_fija_id) como si el cliente la hubiera elegido. Se escribe en pedido_item_opciones DESPUÉS de crear el
// pedido y ANTES de descontar_sabores_pedido: así la función existente descuenta kg_por_unidad del sabor sin modificarse.
// crear_pedido_stock NO se toca (valida que toda opción esté en un grupo de la presentación, y la fija no lo está).
// Silencioso e idempotente: si falla (o el SQL todavía no está aplicado) el pedido sigue intacto.
import type { Db } from '@/lib/pedidos/revision'

export async function aplicarSaborFijo(supabase: Db, pedido_id: string, empresa_id: string): Promise<number> {
  try {
    const { data: items, error: eIt } = await supabase.from('pedido_items').select('id, presentacion_id').eq('pedido_id', pedido_id)
    if (eIt || !Array.isArray(items) || items.length === 0) return 0
    const presIds = [...new Set((items as { presentacion_id: string | null }[]).map(i => i.presentacion_id).filter((x): x is string => !!x))]
    if (presIds.length === 0) return 0
    const { data: prs, error: ePr } = await supabase.from('presentaciones').select('id, opcion_fija_id').in('id', presIds).not('opcion_fija_id', 'is', null)
    if (ePr) { if (ePr.code !== '42703') console.error('[sabor-fijo] lectura de presentaciones falló:', ePr.message); return 0 }   // 42703 = SQL sin aplicar
    const fija = new Map<string, string>((prs ?? []).map((p: { id: string; opcion_fija_id: string }) => [p.id, p.opcion_fija_id]))
    if (fija.size === 0) return 0
    const opIds = [...new Set(fija.values())]
    const { data: ops } = await supabase.from('opciones').select('id, nombre, emoji, color').in('id', opIds).eq('empresa_id', empresa_id)
    const opMap = new Map<string, { nombre: string; emoji: string | null; color: string | null }>((ops ?? []).map((o: { id: string; nombre: string; emoji: string | null; color: string | null }) => [o.id, o]))
    const itemIds = (items as { id: string; presentacion_id: string | null }[]).filter(i => i.presentacion_id && fija.has(i.presentacion_id)).map(i => i.id)
    if (itemIds.length === 0) return 0
    const { data: ya } = await supabase.from('pedido_item_opciones').select('pedido_item_id, opcion_id').in('pedido_item_id', itemIds)
    const yaSet = new Set((ya ?? []).map((r: { pedido_item_id: string; opcion_id: string }) => `${r.pedido_item_id}|${r.opcion_id}`))
    const filas = (items as { id: string; presentacion_id: string | null }[])
      .filter(i => i.presentacion_id && fija.has(i.presentacion_id))
      .map(i => ({ item: i.id, op: fija.get(i.presentacion_id as string) as string }))
      .filter(x => opMap.has(x.op) && !yaSet.has(`${x.item}|${x.op}`))
      .map(x => { const o = opMap.get(x.op)!; return { pedido_item_id: x.item, opcion_id: x.op, nombre_snap: o.nombre, emoji_snap: o.emoji ?? null, color_snap: o.color ?? null } })
    if (filas.length === 0) return 0
    const { error: eIns } = await supabase.from('pedido_item_opciones').insert(filas)
    if (eIns) { console.error('[sabor-fijo] no se pudo guardar el sabor fijo (pedido intacto):', eIns.message); return 0 }
    return filas.length
  } catch (e) {
    console.error('[sabor-fijo] excepción (pedido intacto):', e)
    return 0
  }
}
