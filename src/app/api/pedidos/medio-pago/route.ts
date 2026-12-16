import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { facturarSiCorresponde, resolverEmisor } from '@/lib/facturacion/facturar'
import { pedidosRetenidos, CODIGO_RETENIDO, MENSAJE_RETENIDO, type Db } from '@/lib/pedidos/revision'
import { aplicarMedioPago, esMedioCambiable } from '@/lib/pedidos/medio-pago'

// POST { pedido_id, metodo_nuevo, operador_id } — corrige el medio de pago de un
// pedido YA cobrado (efectivo <-> transferencia). Lo hace el operador de Caja
// (con su PIN). Después del cambio:
//  · si el medio nuevo se factura solo (metodos_auto) y no hay factura → factura.
//  · si ya había factura emitida y el medio nuevo NO se factura → Nota de Crédito.
// La NC nunca se repite: si el pedido ya tiene una, no se emite otra y se avisa.
const COBRADOS = ['PAID', 'PREPARING', 'READY', 'DELIVERED']

export async function POST(request: Request) {
  const { pedido_id, metodo_nuevo, operador_id } = await request.json().catch(() => ({}))
  if (!pedido_id || !esMedioCambiable(metodo_nuevo)) {
    return NextResponse.json({ ok: false, error: 'Datos inválidos' }, { status: 400 })
  }
  const supabase = createAdminClient()
  const db = supabase as unknown as Db

  const { data: pedido } = await supabase.from('pedidos')
    .select('estado, metodo_pago, pagado, tipo_pedido, numero_mesa, empresa_id, sucursal_id, transferencia_cuenta_id, mp_credencial_id')
    .eq('id', pedido_id).single()
  if (!pedido) return NextResponse.json({ ok: false, error: 'Pedido no encontrado' }, { status: 404 })
  if (!COBRADOS.includes(pedido.estado)) {
    return NextResponse.json({ ok: false, error: 'El pedido todavía no está cobrado: cambiá el medio al cobrarlo.' }, { status: 409 })
  }
  if (pedido.numero_mesa != null) {
    return NextResponse.json({ ok: false, error: 'Los pedidos de mesa se cobran desde la cuenta.' }, { status: 409 })
  }
  if (!esMedioCambiable(pedido.metodo_pago)) {
    return NextResponse.json({ ok: false, error: 'Este pedido no se puede cambiar de medio (solo efectivo ↔ transferencia).' }, { status: 409 })
  }
  if (pedido.metodo_pago === metodo_nuevo) {
    return NextResponse.json({ ok: false, error: 'El pedido ya figura con ese medio de pago.' }, { status: 409 })
  }

  // Misma compuerta que /api/pedidos/estado: un pedido en revisión no se factura.
  const ret = await pedidosRetenidos(db, pedido.empresa_id, [pedido_id])
  if (!ret.ok) return NextResponse.json({ ok: false, error: 'No se pudo verificar la revisión de duplicado. Reintentá.' }, { status: 503 })
  if (ret.retenidos.has(pedido_id)) return NextResponse.json({ ok: false, error: MENSAJE_RETENIDO, codigo: CODIGO_RETENIDO }, { status: 409 })

  // Estado fiscal ANTES de cambiar nada
  const { data: facts } = await supabase.from('facturas')
    .select('tipo_cbte, estado').eq('pedido_id', pedido_id).eq('empresa_id', pedido.empresa_id).neq('estado', 'error')
  const hayEmitida = (facts ?? []).some(f => f.estado === 'emitida' && [1, 6, 11].includes(Number(f.tipo_cbte)))
  const hayNC = (facts ?? []).some(f => Number(f.tipo_cbte) === 13)

  // Transferencia implica plata ya recibida; efectivo no toca 'pagado'.
  const extra: Record<string, unknown> = metodo_nuevo === 'transferencia' && pedido.pagado === false ? { pagado: true } : {}
  const ok = await aplicarMedioPago(db, pedido_id, pedido.metodo_pago, metodo_nuevo, operador_id ?? null, extra)
  if (!ok) return NextResponse.json({ ok: false, error: 'No se pudo cambiar (¿alguien lo cambió recién?). Recargá e intentá de nuevo.' }, { status: 409 })

  // ── Facturación según el medio NUEVO ──
  const r = await resolverEmisor(supabase, { ...pedido, metodo_pago: metodo_nuevo }, 'id, estado, activo, auto_facturar, metodos_auto, cert_pem, key_pem')
  const cfg = r.cfg as { activo: boolean; auto_facturar: boolean | null; metodos_auto: unknown } | null
  const metodos = Array.isArray(cfg?.metodos_auto) ? cfg!.metodos_auto as string[] : ['transferencia']
  const seFactura = metodos.includes(metodo_nuevo)
  const pagadoFinal = pedido.pagado === true || metodo_nuevo === 'transferencia' || pedido.estado === 'DELIVERED'

  let aviso: string | null = null
  let fiscal: 'factura' | 'nc' | 'nada' | 'error' = 'nada'

  if (hayEmitida && !seFactura) {
    // Ya estaba facturado y el medio real no se factura → Nota de Crédito
    if (hayNC) {
      aviso = 'El pedido ya tenía una Nota de Crédito. El medio quedó cambiado, pero revisá la factura en Facturas.'
      fiscal = 'error'
    } else {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
      if (!url || !serviceKey) {
        aviso = 'El medio quedó cambiado, pero no se pudo emitir la Nota de Crédito (faltan variables). Hacela desde Facturas.'
        fiscal = 'error'
      } else {
        try {
          const res = await fetch(`${url}/functions/v1/arca-facturar`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ empresa_id: pedido.empresa_id, pedido_id, accion: 'nota_credito' }),
          })
          const d = await res.json().catch(() => null)
          if (d?.ok) fiscal = 'nc'
          else {
            fiscal = 'error'
            aviso = `El medio quedó cambiado, pero la Nota de Crédito NO se emitió (${d?.error ?? 'sin respuesta'}). Revisá en Facturas antes de reintentar.`
          }
        } catch (e) {
          console.error('[medio-pago] NC falló', e)
          fiscal = 'error'
          aviso = 'El medio quedó cambiado, pero la Nota de Crédito NO se pudo emitir. Revisá en Facturas antes de reintentar.'
        }
      }
    }
  } else if (!hayEmitida && seFactura && pagadoFinal) {
    // Silencioso e idempotente (la Edge rechaza pedidos ya facturados); respeta activo/auto_facturar
    await facturarSiCorresponde(pedido_id)
    fiscal = 'factura'
  }

  console.log('[medio-pago]', pedido_id, pedido.metodo_pago, '→', metodo_nuevo, 'operador', operador_id ?? '-', 'fiscal', fiscal)
  return NextResponse.json({ ok: true, fiscal, aviso })
}
