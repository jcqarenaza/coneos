import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

// Elimina un pedido SOLO si no está cobrado (PAID/DELIVERED) ni facturado.
// La regla vive acá (server-side): el cliente no puede saltearla.
export async function POST(request: Request) {
  const { pedido_id, dispositivo_id, operador_id } = await request.json().catch(() => ({}))
  if (!pedido_id) return NextResponse.json({ error: 'pedido_id requerido' }, { status: 400 })

  const supabase = createAdminClient()

  // ── SEGURIDAD: solo una CAJA activa de la misma empresa y sucursal puede eliminar ──
  // Misma validación de dispositivo que /api/operacion/consulta. Sin dispositivo válido
  // no se lee ni se toca nada del pedido (403 antes de cualquier consulta de datos).
  if (!dispositivo_id) return NextResponse.json({ error: 'No autorizado' }, { status: 403 })
  const { data: disp } = await supabase.from('dispositivos')
    .select('id, empresa_id, sucursal_id, tipo, activo').eq('id', dispositivo_id).maybeSingle()
  if (!disp || !disp.activo || disp.tipo !== 'CAJA') {
    return NextResponse.json({ error: 'No autorizado' }, { status: 403 })
  }

  const { data: pedido } = await supabase.from('pedidos')
    .select('id, estado, numero_pedido, empresa_id, sucursal_id, stock_descontado, numero_mesa, pagado, tipo_pedido').eq('id', pedido_id).single()
  if (!pedido) return NextResponse.json({ error: 'Pedido no encontrado' }, { status: 404 })
  // Pedido de otra empresa/sucursal: misma respuesta que "no existe" (no revela datos ajenos).
  if (pedido.empresa_id !== disp.empresa_id || pedido.sucursal_id !== disp.sucursal_id) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 403 })
  }

  // ── STOCK V1 REAL: regla de borrado post-9c ──
  // 9c volvió transitorio a PAID: los COBRADOS viven en PREPARING. La verdad
  // operativa: solo lo NO cobrado se elimina — PENDING_PAYMENT, o pedido de
  // mesa aún sin pagar (su flag pagado SÍ es confiable: nace false).
  const esBorrable = pedido.estado === 'PENDING_PAYMENT' ||
    (pedido.numero_mesa != null && pedido.pagado === false)
  if (!esBorrable) {
    return NextResponse.json({ error: 'No se puede eliminar un pedido ya cobrado' }, { status: 409 })
  }

  const { data: factura } = await supabase.from('facturas')
    .select('id').eq('pedido_id', pedido_id).eq('estado', 'emitida').maybeSingle()
  if (factura) {
    return NextResponse.json({ error: 'El pedido tiene factura emitida — corresponde Nota de Crédito, no eliminación' }, { status: 409 })
  }

  // ── STOCK: devolución TRANSACCIONAL E IDEMPOTENTE ──
  // Una sola RPC hace, en UNA transacción: lock del pedido, cálculo por snapshot
  // (cantidad × factor_stock_snap; NULL = factor 1), ajuste de stock con libro y
  // baja del flag stock_descontado. Todo o nada: si falla, el flag sigue en true,
  // no se devolvió nada y se puede reintentar. Reintento/doble click → no-op.
  // stock_descontado NULL (dato sin flag): se trata EXPLÍCITAMENTE como "no se descontó", igual que la RPC (motivo FLAG_NULL): solo `true` devuelve stock.
  if (pedido.stock_descontado == null) console.warn('[pedidos/eliminar] stock_descontado NULL en el pedido', pedido_id, '— se trata como no descontado')
  if (pedido.stock_descontado === true) {
    // E2-b: si la venta descontó de hojas por rama (movimientos con rama_id), la devolución la hace devolver_stock_pedido_caja
    // (valida la caja, devuelve desde el libro original, idempotente). Productos en modelo 'producto': camino de siempre, sin cambios.
    // Si no se puede saber cómo se descontó, FAIL-CLOSED: no se elimina nada.
    const { count: movsRama, error: errRama } = await supabase.from('stock_movimientos')
      .select('id', { count: 'exact', head: true }).eq('pedido_id', pedido_id).not('rama_id', 'is', null)
    if (errRama) {
      console.error('[pedidos/eliminar] no se pudo leer el libro de stock', errRama.message)
      return NextResponse.json({ error: 'No se pudo devolver el stock. El pedido NO se eliminó: reintentá.' }, { status: 500 })
    }
    if ((movsRama ?? 0) > 0) {
      const { data: dev, error: errCaja } = await supabase.rpc('devolver_stock_pedido_caja', {
        p_empresa: pedido.empresa_id, p_pedido: pedido_id, p_dispositivo: dispositivo_id,
      })
      if (errCaja) {
        console.error('[pedidos/eliminar] devolver_stock_pedido_caja', errCaja.message)
        return NextResponse.json({ error: 'No se pudo devolver el stock. El pedido NO se eliminó: reintentá.' }, { status: 500 })
      }
      const estadoDev = (dev as { estado?: string } | null)?.estado
      if (estadoDev !== 'devuelto' && estadoDev !== 'sin_efecto') {
        // incidencia / inconsistente: la base registró el caso y NO movió stock; no se elimina hasta revisarlo
        return NextResponse.json({ error: 'El stock de este pedido requiere revisión. El pedido NO se eliminó.' }, { status: 409 })
      }
    } else {
      const { error: errDev } = await supabase.rpc('devolver_stock_pedido', {
        p_empresa_id: pedido.empresa_id, p_pedido_id: pedido_id,
      })
      if (errDev) {
        console.error('[pedidos/eliminar] devolver_stock_pedido', errDev.message)
        return NextResponse.json({ error: 'No se pudo devolver el stock. El pedido NO se eliminó: reintentá.' }, { status: 500 })
      }
    }
  }

  // Stock por sabor en kilos: devuelve lo descontado (idempotente). Si la función todavía no existe, no hay nada que devolver.
  {
    const { error: errSab } = await supabase.rpc('devolver_sabores_pedido', { p_empresa: pedido.empresa_id, p_pedido: pedido_id })
    if (errSab && errSab.code !== 'PGRST202' && errSab.code !== '42883') {
      console.error('[pedidos/eliminar] devolver_sabores_pedido', errSab.message)
      return NextResponse.json({ error: 'No se pudo devolver el stock de sabores. El pedido NO se eliminó: reintentá.' }, { status: 500 })
    }
  }

  // Trazabilidad: quién eliminó queda en las devoluciones del libro. Solo si ese operador tiene sesión abierta
  // en esta caja. Es informativo: si algo falla, la eliminación sigue igual.
  if (operador_id) {
    const { data: ses } = await supabase.from('operator_sessions').select('id')
      .eq('dispositivo_id', disp.id).eq('operador_id', operador_id).is('fin', null).limit(1).maybeSingle()
    const { data: oper } = ses ? await supabase.from('operadores').select('nombre').eq('id', operador_id).maybeSingle() : { data: null }
    const nombreOp = (oper as { nombre: string } | null)?.nombre
    if (nombreOp) {
      const { data: devs } = await supabase.from('stock_movimientos').select('id, detalle').eq('pedido_id', pedido_id).eq('motivo', 'devolucion')
      for (const d of (devs ?? []) as { id: string; detalle: string | null }[]) {
        const { error: eQ } = await supabase.from('stock_movimientos')
          .update({ detalle: `${d.detalle ?? 'Devolucion por eliminacion de pedido'} · por ${nombreOp}` } as never).eq('id', d.id)
        if (eQ) console.error('[pedidos/eliminar] no se pudo anotar el operador', eQ.message)
      }
    }
  }

  // Beneficios: revertir puntos del pedido (ganados se restan, canjes se devuelven)
  const { data: movs } = await supabase.from('beneficios_movimientos')
    .select('id, cliente_id, puntos, tipo').eq('pedido_id', pedido_id)
  for (const m of movs ?? []) {
    const { data: cli } = await supabase.from('clientes_beneficios')
      .select('puntos, puntos_historicos').eq('id', m.cliente_id).single()
    if (cli) {
      await supabase.from('clientes_beneficios').update({
        puntos: cli.puntos - m.puntos,
        puntos_historicos: m.tipo === 'ganado' ? Math.max(0, cli.puntos_historicos - m.puntos) : cli.puntos_historicos,
        updated_at: new Date().toISOString(),
      }).eq('id', m.cliente_id)
      await supabase.from('beneficios_movimientos').insert({
        empresa_id: pedido.empresa_id,
        cliente_id: m.cliente_id, tipo: 'reversa', puntos: -m.puntos,
        detalle: `Reversa por eliminación del pedido #${pedido.numero_pedido}`,
      })
    }
  }
  await supabase.from('beneficios_movimientos').delete().eq('pedido_id', pedido_id)

  // Borrado en orden por FKs
  const { data: items } = await supabase.from('pedido_items').select('id').eq('pedido_id', pedido_id)
  const itemIds = (items ?? []).map(i => i.id)
  if (itemIds.length > 0) await supabase.from('pedido_item_opciones').delete().in('pedido_item_id', itemIds)
  await supabase.from('pedido_items').delete().eq('pedido_id', pedido_id)
  // E2: comprobantes retirada (tabla legacy rota — el registro real vive en facturas)
  await supabase.from('facturas').delete().eq('pedido_id', pedido_id) // solo no-emitidas llegan acá
  const { error } = await supabase.from('pedidos').delete().eq('id', pedido_id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({ ok: true, eliminado: pedido.numero_pedido })
}
