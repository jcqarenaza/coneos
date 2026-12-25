import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolverPago } from '@/lib/pagos/resolver'
import { esSlotValido, type Franja, generarSlots } from '@/lib/takeaway/slots'
import { facturarSiCorresponde } from '@/lib/facturacion/facturar'
import { estaAbierto, diaOperativo, diaHabilita, diaSemanaAR, horaMinutosAR, type Franja, type HorarioPorDia } from '@/lib/horarios'
import { canalDePedido } from '@/lib/pagos/mp'
import { calcularHuella, reclamarOperacion, soloDigitos, esUuid, errorProbadoSinPedido, MENSAJE_REPETIDO, MENSAJE_PEDIDO_ACTIVO, esAlcanceBloqueo, leerLlaveBloqueo } from '@/lib/pedidos/repetidos'
import { promoPedible, type VigenciaPromo } from '@/lib/promos/vigencia'
import { aplicarSaborFijo } from '@/lib/pedidos/sabor-fijo'
import type { Db } from '@/lib/pedidos/revision'

// Todo pedido rechazado queda en los logs con su motivo (sin datos del cliente), para poder responder "no me deja pedir".
export async function POST(request: Request) {
  const copia = request.clone()
  const res = await crearPedido(request)
  if (res.status >= 400) {
    try {
      const b = await copia.json().catch(() => ({})) as Record<string, unknown>
      const r = await res.clone().json().catch(() => ({})) as { error?: unknown; codigo?: unknown }
      console.warn('[pedidos] RECHAZADO:', JSON.stringify({ status: res.status, motivo: r.error, codigo: r.codigo, origen: b.origen, tipo: b.tipo_pedido, empresa_id: b.empresa_id, sucursal_id: b.sucursal_id }))
    } catch { /* el registro nunca puede afectar al pedido */ }
  }
  return res
}

async function crearPedido(request: Request) {
  const body = await request.json()
  const {
    empresa_id, sucursal_id, dispositivo_id, items,
    metodo_pago, origen = 'KIOSK', visitante_id = null,
    tipo_pedido = 'kiosk', costo_envio = 0, datos_delivery = null,
    // MESA: número de mesa + nombre del cliente; pago_mp true = paga ya con MP,
    // false = "pagar al mozo" (va a cocina sin cobrar, queda por cobrar en caja)
    numero_mesa = null, nombre_cliente = null, pago_mp = false, // V1.5: solo takeaway; null = lo antes posible
    venta_caja = false, // 9c: venta manual de mostrador (nace cobrada)
    // COBRO CON CUENTA ELEGIDA (JC 25/09): SOLO honrados con venta_caja —
    // vidrieras y kiosk siguen resolviendo por config del canal, intactos.
    cuenta_transferencia_id = null, mp_credencial_id = null,
  } = body
  let hora_retiro = body.hora_retiro ?? null

  console.log('[pedidos] body recibido:', JSON.stringify({ empresa_id, sucursal_id, items_length: items?.length, origen }))

  if (!empresa_id || !sucursal_id || !items?.length) {
    return NextResponse.json({ error: 'Datos incompletos', debug: { empresa_id, sucursal_id, items_length: items?.length } }, { status: 400 })
  }

  const supabase = createAdminClient()

  // ── VALIDACIÓN del override de cuenta (ANTES de la RPC: si la cuenta no
  // sirve, el pedido NO nace — patrón server-authoritative de asignar_mapeo) ──
  let cuentaElegida: string | null = null
  let credencialElegida: string | null = null
  if (venta_caja && metodo_pago === 'transferencia' && cuenta_transferencia_id) {
    const { data: cta } = await supabase.from('cuentas_transferencia')
      .select('id, sucursal_id, activo')
      .eq('id', cuenta_transferencia_id).eq('empresa_id', empresa_id).maybeSingle()
    if (!cta) return NextResponse.json({ error: 'Esa cuenta no existe o no es de tu empresa' }, { status: 403 })
    if (cta.sucursal_id !== sucursal_id) return NextResponse.json({ error: 'Esa cuenta pertenece a otra sucursal' }, { status: 403 })
    if (!cta.activo) return NextResponse.json({ error: 'La cuenta está inactiva — elegí otra' }, { status: 400 })
    cuentaElegida = cta.id
  }
  if (venta_caja && metodo_pago === 'mp' && mp_credencial_id) {
    const { data: cred } = await supabase.from('mp_credenciales')
      .select('id, sucursal_id, activo')
      .eq('id', mp_credencial_id).eq('empresa_id', empresa_id).maybeSingle()
    if (!cred) return NextResponse.json({ error: 'Esa cuenta de MP no existe o no es de tu empresa' }, { status: 403 })
    if (cred.sucursal_id !== null && cred.sucursal_id !== sucursal_id) return NextResponse.json({ error: 'Esa cuenta de MP es exclusiva de otra sucursal' }, { status: 403 })
    if (!cred.activo) return NextResponse.json({ error: 'La cuenta de MP está desactivada — elegí otra' }, { status: 400 })
    credencialElegida = cred.id
  }

  // ══ CICLO A — EL TECHO: horario general de la sucursal ══
  // Guard temprano, ANTES de la RPC: un rechazo no consume numeración ni
  // efecto alguno (patrón C). La venta manual de caja está EXENTA: el
  // operador ES el horario. null = sin restricción (contrato CTO).
  // ANTICIPADO (decisión JC 22/09): TAKE AWAY queda EXENTO del techo — se
  // rige por sus propias franjas/slots más abajo (pedir a la mañana para
  // retirar a la tarde vale: entra ya y es el primero de la cola de siempre)
  // 📅 HORARIO POR DÍAS (contrato CTO 23/09): los días viven en la fila
  // Negocio y TODOS los canales los heredan — el techo horario sigue
  // exceptuando a TA, pero un DÍA apagado cierra TODO (TA incluido):
  // "los lunes no abrimos" = no hay quien sirva un retiro.
  if (!venta_caja) {
    const { data: suc } = await supabase.from('sucursales')
      .select('activo, horario_general, mensaje_cerrado, tolerancia_cierre, dias_apertura, horario_por_dia')
      .eq('id', sucursal_id).maybeSingle()
    // CICLO SUCURSALES (orden CTO): activo con dientes — sucursal
    // desactivada NO OPERA, ningún canal, ninguna pestaña vieja.
    if (suc && (suc as { activo?: boolean }).activo === false) {
      return NextResponse.json({ error: '🟠 Esta sucursal no se encuentra disponible.' }, { status: 409 })
    }
    const techo = (suc?.horario_general as Franja[] | null) ?? null
    const dias = (suc?.dias_apertura as number[] | null) ?? null
    const porDia = (suc?.horario_por_dia as HorarioPorDia | null) ?? null
    const tol = Number(suc?.tolerancia_cierre ?? 0)
    const msgCerrado = suc?.mensaje_cerrado ?? '🔒 El local está cerrado. Volvé a hacer tu pedido dentro del horario de atención.'
    if (tipo_pedido === 'takeaway') {
      // TA: exento de HORAS, no de DÍAS — jornada vigente o día que habilita
      if (!diaOperativo(techo, dias, tol, horaMinutosAR(), diaSemanaAR(), porDia)) {
        return NextResponse.json({ error: msgCerrado }, { status: 409 })
      }
    } else {
      const abierto = porDia
        ? estaAbierto(techo, tol, horaMinutosAR(), dias, diaSemanaAR(), porDia)
        : ((!techo || techo.length === 0)
          ? diaHabilita(dias, diaSemanaAR())
          : estaAbierto(techo, tol, horaMinutosAR(), dias))
      if (!abierto) {
        return NextResponse.json({ error: msgCerrado }, { status: 409 })
      }
    }
  }

  // Guard de la llave de MESAS (FIX matriz 22/09): espejo del contexto —
  // el server manda aunque la pestaña del QR haya quedado abierta de antes
  if (tipo_pedido === 'mesa') {
    const { data: cfgMesa } = await supabase.from('empresa_config').select('mesas_activo').eq('empresa_id', empresa_id).maybeSingle()
    if (cfgMesa?.mesas_activo === false) {
      return NextResponse.json({ error: 'Los pedidos desde la mesa están pausados en este momento — pedí en el mostrador.' }, { status: 409 })
    }
  }

  // Validación server-side para pedidos DELIVERY: pausa y horario con tolerancia
  // (CICLO A: la evaluación de franjas se unificó en la fuente única @/lib/horarios)
  if (origen === 'DELIVERY') {
    const { data: dc } = await supabase
      .from('delivery_config')
      .select('activo, pausado, horarios, tolerancia_cierre, mensaje_pausa, mensaje_fuera_horario, permitir_programado')
      .eq('sucursal_id', sucursal_id)
      .maybeSingle()

    if (dc) {
      if (dc.pausado) {
        return NextResponse.json({ error: dc.mensaje_pausa ?? 'El delivery está pausado momentáneamente.' }, { status: 409 })
      }
      const horarios = (dc.horarios as Franja[] | null) ?? []
      if (dc.activo && horarios.length > 0) {
        const dentro = estaAbierto(horarios, Number(dc.tolerancia_cierre ?? 5))
        if (!dentro) {
          return NextResponse.json({ error: dc.mensaje_fuera_horario ?? 'El delivery ya cerró por hoy.' }, { status: 409 })
        }
      }
    }
  }

  // Validación server-side para pedidos TAKE AWAY: horario propio del canal
  // FIX V1.5 (bug preexistente cazado por la matriz): esta rama vivía ANIDADA
  // dentro de la rama delivery — takeaway ≠ delivery, jamás corría. Ahora es
  // hermana: la validación de horario del canal TA corre de verdad.
  // (mismo motor que delivery, leyendo takeaway_config — decisión CTO: horarios
  // independientes; sin pausa ni costo de envío, el canal no los tiene)
  // DELIVERY PROGRAMADO V1 (orden JC): hora/franja de entrega solicitada.
  // Pedido NORMAL (entra ya a Preparación) + dato temporal. Solo con la llave
  // del comercio; slot validado con LA MISMA fuente que TA (jamás 2do motor).
  // ASAP (sin hora_retiro) = flujo actual intacto. Techo y horario del canal
  // ya validaron arriba: programado solo existe con delivery OPERATIVO.
  if (tipo_pedido === 'delivery' && hora_retiro) {
    const { data: dcProg } = await supabase.from('delivery_config')
      .select('permitir_programado, horarios').eq('sucursal_id', sucursal_id).maybeSingle()
    if (dcProg?.permitir_programado !== true) {
      return NextResponse.json({ error: 'Este local no acepta entregas programadas.' }, { status: 409 })
    }
    if (!esSlotValido((dcProg.horarios as Franja[] | null) ?? [], String(hora_retiro))) {
      return NextResponse.json({ error: 'Esa franja de entrega ya no está disponible — elegí otra.' }, { status: 409 })
    }
  }

  if (tipo_pedido === 'takeaway') {
    const { data: tc } = await supabase
      .from('takeaway_config')
      .select('activo, horarios, tolerancia_cierre, mensaje_fuera_horario, acepta_anticipado')
      .eq('sucursal_id', sucursal_id)
      .maybeSingle()
    if (!tc?.activo) {
      return NextResponse.json({ error: 'El take away no está disponible en esta sucursal.' }, { status: 409 })
    }
    const horariosTa = (tc.horarios as { desde: string; hasta: string }[] | null) ?? []
    if (horariosTa.length > 0) {
      const tolerancia = Number(tc.tolerancia_cierre ?? 5)
      const horaArg = new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date())
      const [hh, mm] = horaArg.split(':').map(Number)
      const minActual = hh * 60 + mm
      const dentro = horariosTa.some(({ desde, hasta }) => {
        const [dh, dm] = desde.split(':').map(Number)
        const [hah, ham] = hasta.split(':').map(Number)
        const minDesde = dh * 60 + dm
        const finCrudo = hah * 60 + ham
        const cruzaMedianoche = finCrudo < minDesde
        const minHasta = cruzaMedianoche ? (finCrudo + tolerancia) % 1440 : Math.min(finCrudo + tolerancia, 1439)
        if (cruzaMedianoche) return minActual >= minDesde || minActual <= minHasta
        return minActual >= minDesde && minActual <= minHasta
      })
      if (!dentro) {
        // ANTICIPADO (decisión JC): fuera de la franja pero con slots de HOY
        // por delante → el pedido entra igual — "será el primero". Sin hora
        // elegida, se le asigna el PRIMER slot (la apertura). Sin slots
        // restantes (ya cerró de verdad) → rechazo de siempre.
        const slotsHoy = tc.acepta_anticipado === true ? generarSlots(horariosTa) : []
        if (slotsHoy.length === 0) {
          return NextResponse.json({ error: tc.mensaje_fuera_horario ?? 'El take away ya cerró por hoy.' }, { status: 409 })
        }
        if (!hora_retiro) hora_retiro = slotsHoy[0].iso
      }
    }
    // V1.5: hora de retiro elegida — validación server con la MISMA fuente que
    // genera los slots del contexto (jamás confiar el slot del cliente). Slot
    // vencido o inventado = 409 amable; sin hora = lo antes posible.
    if (hora_retiro && !esSlotValido((tc.horarios as Franja[] | null) ?? [], String(hora_retiro))) {
      return NextResponse.json({ error: 'Ese horario de retiro ya no está disponible — elegí otro.' }, { status: 409 })
    }
  }

  // ══ F-C — GUARD DE MEDIOS DE PAGO POR CANAL (orden CTO 20/09) ══
  // NO NEGOCIABLE: la regla de negocio de cobro se garantiza ACÁ, no en la UI.
  // El cliente puede mandar cualquier metodo_pago — el server resuelve los
  // permitidos del canal contra sucursal_pagos y rechaza con 409 ANTES de la
  // RPC (patrón rechazo-temprano: no consume numeración ni efecto alguno).
  // EXENTOS: venta_caja (operador cobrando presencial, mismo criterio que su
  // exención de horario) y MESA (fuera de F-C por orden CTO — su circuito de
  // cuentas/pagar-al-mozo no se toca).
  // MP no se valida acá: su disponibilidad real la resuelve la credencial en
  // /api/mp/preferencia (server-authoritative desde Fase 4) — un pedido
  // PENDING_PAYMENT con mp sin credencial muere ahí, sin efectos.
  // La regla se evalúa AL CREAR: pedidos previos a un cambio de toggle no se
  // modifican retroactivamente (decisión CTO).
  if (!venta_caja && origen !== 'MESA' && (metodo_pago === 'efectivo' || metodo_pago === 'transferencia')) {
    const canalGuard = canalDePedido(tipo_pedido).toLowerCase() as 'kiosk' | 'delivery' | 'takeaway' | 'mesa' | 'caja'
    const { data: sp } = await supabase.from('sucursal_pagos')
      .select('acepta_efectivo, acepta_transferencia, acepta_efectivo_kiosk, acepta_efectivo_delivery, acepta_efectivo_mesa, acepta_efectivo_takeaway, acepta_transferencia_kiosk, acepta_transferencia_delivery, acepta_transferencia_mesa, acepta_transferencia_takeaway')
      .eq('sucursal_id', sucursal_id).eq('empresa_id', empresa_id).maybeSingle()
    // Sin fila de pagos = comportamiento histórico (todo permitido por default)
    if (sp) {
      const llave = (base: boolean | null, porCanal: Record<string, boolean | null>): boolean => {
        const canalKey = canalGuard === 'caja' ? 'kiosk' : canalGuard // caja pública no existe; defensa
        const especifica = porCanal[canalKey]
        return (base ?? true) && (especifica ?? true)
      }
      const permitido = metodo_pago === 'efectivo'
        ? llave(sp.acepta_efectivo, { kiosk: sp.acepta_efectivo_kiosk, delivery: sp.acepta_efectivo_delivery, mesa: sp.acepta_efectivo_mesa, takeaway: sp.acepta_efectivo_takeaway })
        : llave(sp.acepta_transferencia, { kiosk: sp.acepta_transferencia_kiosk, delivery: sp.acepta_transferencia_delivery, mesa: sp.acepta_transferencia_mesa, takeaway: sp.acepta_transferencia_takeaway })
      if (!permitido) {
        return NextResponse.json({ error: 'Ese medio de pago no está disponible para este pedido. Elegí otro método.' }, { status: 409 })
      }
    }
  }

  // SABORES POR KILO — AGOTADO bloquea: un sabor con fila de stock en esta
  // sucursal y 0 kg no se puede pedir (si quedan 200 g, la venta pasa y deja 0;
  // la siguiente ya rebota). Sin fila = no se controla. Falla abierta: si la
  // tabla no existe o la consulta falla, no se bloquea (no tumba ventas).
  // Va ANTES de resolver/cerrar/crear la cuenta de MESA: un rechazo no debe
  // dejar efectos (cuenta vacía o cuenta anterior cerrada). Solo lee `items`
  // (las opciones no las toca el prorrateo de promos), mismo contrato 409.
  {
    const itemsStock: { opciones?: { opcion_id: string; nombre_snap?: string }[] }[] = items
    const opIdsKg = [...new Set(itemsStock.flatMap(i => (i.opciones ?? []).map(o => String(o.opcion_id))))]
    if (opIdsKg.length > 0) {
      const { data: kgRows, error: kgErr } = await supabase.from('stock_sabor').select('opcion_id, kg').eq('empresa_id', empresa_id).eq('sucursal_id', sucursal_id).in('opcion_id', opIdsKg)
      if (!kgErr) {
        const agot = (kgRows ?? []).filter((r: { kg: number | string }) => Number(r.kg) <= 0).map((r: { opcion_id: string }) => r.opcion_id)
        if (agot.length > 0) {
          const nom = itemsStock.flatMap(i => i.opciones ?? []).find(o => agot.includes(String(o.opcion_id)))?.nombre_snap ?? 'un sabor'
          return NextResponse.json({ error: `Sabor agotado: ${nom}. Elegí otro.`, codigo: 'SABOR_AGOTADO' }, { status: 409 })
        }
      }
    }
  }

  // ── MESA: validación PURA del número de mesa (sin efectos). La cuenta de mesa se resuelve MÁS ABAJO, recién cuando todo
  // lo que puede rechazar el pedido sin crearlo (sabor agotado, promos, reclamo de operación) ya pasó: un rechazo no debe abrir una
  // cuenta vacía ni cerrar la cuenta anterior (ver «MESA: resolver la cuenta» antes de la RPC). ──
  if (origen === 'MESA' && (!numero_mesa || Number(numero_mesa) < 1)) {
    return NextResponse.json({ error: 'Falta el número de mesa' }, { status: 400 })
  }

  // ── Creación TRANSACCIONAL vía RPC crear_pedido_stock (Stock V1) ──
  // Numeración serializada + descuento atómico de stock + pedido + items +
  // opciones en un solo COMMIT. Con controla_stock=false en todos los
  // productos la RPC no toca stock y el resultado es idéntico al histórico.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const dispositivoIdSano = typeof dispositivo_id === 'string' && UUID_RE.test(dispositivo_id) ? dispositivo_id : null

  const codigo_retiro = Math.random().toString(36).substring(2, 6).toUpperCase()
  const esMesa = origen === 'MESA'

  // ══ PROMOCIONES V1 — E1-C (GO CTO 11/10): PRECIO AUTORITATIVO ══
  // Los componentes de combo llegan agrupados por combo_ref; el precio de
  // cada hijo lo fija ESTE server (lo que mande el browser se descarta):
  // prorrateo proporcional al precio de lista, redondeado a centavo, con
  // el ajuste del resto en el PRIMER slot (determinista) + los adicionales
  // PAGOS de cada hijo encima del suyo. Σ hijos == promo.precio + Σ adic,
  // que es EXACTAMENTE lo que la RPC v1.5 exige. El prorrateo es PRECIO
  // cobrado: no toca costos ni kardex (condición CTO sellada).
  type ItemIn = {
    presentacion_id: string; nombre_producto_snap: string; nombre_presentacion_snap: string
    precio_snap: number; cantidad: number
    promo_id?: string | null; combo_ref?: string | null; promo_slot_id?: string | null
    opciones?: { opcion_id: string; nombre_snap: string; emoji_snap: string | null; color_snap: string | null }[]
  }
  const itemsIn: ItemIn[] = items
  const refs = [...new Set(itemsIn.filter(i => i.combo_ref && i.promo_id).map(i => String(i.combo_ref)))]
  if (refs.length > 0) {
    const promoIds = [...new Set(itemsIn.filter(i => i.promo_id).map(i => String(i.promo_id)))]
    const presIds = [...new Set(itemsIn.filter(i => i.combo_ref).map(i => String(i.presentacion_id)))]
    const opIds = [...new Set(itemsIn.filter(i => i.combo_ref).flatMap(i => (i.opciones ?? []).map(o => o.opcion_id)))]
    // Vigencia de la promo AL CREAR EL PEDIDO (fecha y hora de Argentina; margen al cierre configurable por promo, 5 min por defecto).
    // Si las migraciones de horas / margen aún no están aplicadas, degrada sin romper.
    const consultaPromo = (cols: string) => supabase.from('promociones').select(cols).in('id', promoIds).eq('empresa_id', empresa_id)
    const SEL_PV = 'id, nombre, precio, activo, vigencia_desde, vigencia_hasta, hora_desde, hora_hasta, gracia_cierre_min'
    const consultaPromos = async () => {
      // Intenta con todo; si faltan columnas de migraciones aún no aplicadas, degrada de a una.
      for (const cols of [SEL_PV, SEL_PV.replace(', gracia_cierre_min', ''), SEL_PV.replace(', hora_desde, hora_hasta, gracia_cierre_min', '')]) {
        const r = await consultaPromo(cols)
        if (!r.error) return r
      }
      return consultaPromo(SEL_PV.replace(', hora_desde, hora_hasta, gracia_cierre_min', ''))
    }
    const [{ data: promosDb }, { data: presDb }, { data: opsDb }, { data: slotsDb }] = await Promise.all([
      consultaPromos(),
      supabase.from('presentaciones').select('id, precio').in('id', presIds).eq('empresa_id', empresa_id),
      opIds.length ? supabase.from('opciones').select('id, precio_adicional').in('id', opIds).eq('empresa_id', empresa_id) : Promise.resolve({ data: [] }),
      supabase.from('promo_slots').select('id, orden').in('promo_id', promoIds),
    ])
    const promoPrecio: Record<string, number> = {}; (promosDb ?? []).forEach((p: { id: string; precio: number }) => { promoPrecio[p.id] = Number(p.precio) })
    for (const p of (promosDb ?? []) as unknown as ({ id: string; nombre: string; activo: boolean } & VigenciaPromo)[]) {
      if (p.activo === false || !promoPedible(p)) {
        return NextResponse.json({ error: `La promo "${p.nombre}" ya no está vigente. Sacala del carrito para continuar.`, codigo: 'PROMO_FUERA_DE_VIGENCIA', promo_id: p.id }, { status: 409 })
      }
    }
    const presPrecio: Record<string, number> = {}; (presDb ?? []).forEach((p: { id: string; precio: number }) => { presPrecio[p.id] = Number(p.precio) })
    const opPrecio: Record<string, number> = {}; ((opsDb ?? []) as { id: string; precio_adicional: number }[]).forEach(o => { opPrecio[o.id] = Number(o.precio_adicional ?? 0) })
    const slotOrden: Record<string, number> = {}; (slotsDb ?? []).forEach((s: { id: string; orden: number }) => { slotOrden[s.id] = s.orden })
    for (const ref of refs) {
      const grupo = itemsIn.filter(i => String(i.combo_ref) === ref)
        .sort((a, b) => (slotOrden[String(a.promo_slot_id)] ?? 99) - (slotOrden[String(b.promo_slot_id)] ?? 99))
      const total = promoPrecio[String(grupo[0]?.promo_id)] 
      if (!total || grupo.length === 0) return NextResponse.json({ error: 'Promoción inválida' }, { status: 400 })
      const listas = grupo.map(i => presPrecio[String(i.presentacion_id)] ?? 0)
      const sumaLista = listas.reduce((a, b) => a + b, 0)
      // base por hijo: proporcional a lista (o partes iguales si lista=0), a centavo
      let asignado = 0
      grupo.forEach((i, idx) => {
        const base = idx === grupo.length - 1
          ? Math.round((total - asignado) * 100) / 100
          : Math.round((sumaLista > 0 ? total * listas[idx] / sumaLista : total / grupo.length) * 100) / 100
        asignado = Math.round((asignado + base) * 100) / 100
        const adic = (i.opciones ?? []).reduce((s, o) => s + (opPrecio[o.opcion_id] ?? 0), 0)
        i.precio_snap = Math.round((base + adic) * 100) / 100
        i.cantidad = 1
      })
    }
  }

  // (El chequeo de SABOR AGOTADO corre más arriba, antes de resolver la cuenta de MESA.)

  const itemsRpc = itemsIn.map((item: ItemIn) => ({
    presentacion_id: item.presentacion_id || null,
    nombre_producto_snap: item.nombre_producto_snap,
    nombre_presentacion_snap: item.nombre_presentacion_snap,
    precio_snap: item.precio_snap,
    cantidad: item.cantidad,
    opciones: (item.opciones ?? []).map(op => ({
      opcion_id: op.opcion_id, nombre_snap: op.nombre_snap,
      emoji_snap: op.emoji_snap, color_snap: op.color_snap,
    })),
    promo_id: item.promo_id || null,
    combo_ref: item.combo_ref || null,
    promo_slot_id: item.promo_slot_id || null,
  }))

  // ══ PEDIDOS REPETIDOS + IDEMPOTENCIA POR OPERACIÓN (GO CTO 8/11) ══
  // Reemplaza el anti-duplicado fijo de 30 min (01/11). Todo se decide en la base, de forma atómica
  // (reclamar_operacion_pedido, lock por empresa+sucursal+contenido), ANTES de la RPC de stock:
  //  · mismo envío reintentado (doble clic, timeout, refresh, solicitudes simultáneas) → devuelve el MISMO pedido;
  //  · mismo contenido, misma persona, dentro de la ventana que configuró el negocio → 409 con advertencia;
  //    "Sí, continuar" solo vale para ESA operación ya advertida (mismo contenido, identidad y sucursal);
  //  · pedidos cancelados/eliminados no cuentan; una ventana desactivada no advierte nunca.
  // La identidad sale del servidor (teléfono de datos_delivery, visitante, dispositivo). Alcance: canales de cliente
  // (kiosco, delivery, take away, mesa); la venta de caja queda afuera. FAIL-CLOSED (CTO 8/11): si no se puede
  // reclamar la operación NO se crea el pedido sin protección: se responde 503 recuperable y el cliente reintenta.
  // La garantía "una operación = un pedido" la da la base: pedidos.operacion_id con índice único parcial dentro de
  // crear_pedido_stock v1.7; pedido_operaciones es registro auxiliar y fuente de la advertencia.
  let operacionReclamada: string | null = null
  if (!venta_caja) {
    // UUID OBLIGATORIO (revisión CTO 8/11): el servidor NO inventa la identidad de la operación. Si lo hiciera y se perdiera la respuesta, el
    // cliente no conocería ese id y su reintento sería otra operación (otro pedido). Sin un uuid válido del cliente no se crea nada.
    if (!esUuid(body.operacion_id)) {
      return NextResponse.json({ error: 'Falta el identificador de la operación. Actualizá la página e intentá de nuevo.', codigo: 'OPERACION_ID_REQUERIDO' }, { status: 400 })
    }
    const operacionId: string = body.operacion_id
    const huella = calcularHuella({ sucursal_id, tipo_pedido: esMesa ? 'mesa' : tipo_pedido, origen, numero_mesa: esMesa ? numero_mesa : null, items: itemsRpc })
    // BLOQUEO DE DUPLICADOS (CTO 13/11): solo delivery/take away online Y solo si la empresa prendió la llave (apagada por defecto).
    // Sin llave o fuera de alcance, la llamada es la histórica y nada cambia (kiosco, caja y mesas no pasan por acá con bloqueo).
    const enAlcanceBloqueo = esAlcanceBloqueo({ origen, esMesa, venta_caja }) && await leerLlaveBloqueo(supabase as unknown as Parameters<typeof leerLlaveBloqueo>[0], empresa_id)
    const reclamo = await reclamarOperacion(supabase as unknown as Parameters<typeof reclamarOperacion>[0], {
      empresa_id, sucursal_id, operacion_id: operacionId, huella,
      telefono: soloDigitos((datos_delivery as { telefono?: string } | null)?.telefono),
      visitante: typeof visitante_id === 'string' && visitante_id ? visitante_id.slice(0, 80) : null,
      dispositivo_id: dispositivoIdSano, confirmar: body.confirmar_advertencia === true,
      ...(enAlcanceBloqueo ? { bloqueo: { confirmar_otro: body.confirmar_otro_pedido === true } } : {}),
    })
    if (reclamo.tipo === 'EXISTENTE') {
      const { data: ex } = reclamo.pedido_id
        ? await supabase.from('pedidos').select('id, numero_pedido, codigo_retiro, hora_retiro').eq('id', reclamo.pedido_id).maybeSingle()
        : { data: null }
      if (!ex) return NextResponse.json({ error: 'Ese pedido ya no existe. Hacé uno nuevo.' }, { status: 409 })
      return NextResponse.json({ pedido: ex, reutilizado: true })
    }
    if (reclamo.tipo === 'DUPLICADO') {
      return NextResponse.json({
        error: MENSAJE_REPETIDO,
        duplicado: { operacion_id: operacionId, ventana_minutos: reclamo.ventana_minutos, id: reclamo.existente.pedido_id, numero_pedido: reclamo.existente.numero_pedido, estado: reclamo.existente.estado },
      }, { status: 409 })
    }
    // Modo bloqueo (aviso, D1 14/11: idéntico o distinto, el cliente puede continuar y el pedido queda en revisión). La clave de respuesta es `bloqueo` (NO `duplicado`): una pestaña vieja que no conoce el bloqueo no muestra el modal
    // con "Sí, continuar" —que acá no serviría de nada— sino el texto de `error`.
    if (reclamo.tipo === 'PEDIDO_ACTIVO') {
      return NextResponse.json({
        error: MENSAJE_PEDIDO_ACTIVO,
        bloqueo: { tipo: 'ACTIVO', operacion_id: operacionId, ventana_horas: reclamo.ventana_horas, coincidencia: reclamo.coincidencia, ...(reclamo.existente.mismo_visitante ? { id: reclamo.existente.pedido_id, numero_pedido: reclamo.existente.numero_pedido, estado: reclamo.existente.estado } : {}), permite_otro: true },
      }, { status: 409 })
    }
    if (reclamo.tipo === 'EN_PROCESO') return NextResponse.json({ error: 'Tu pedido se está procesando. Esperá un momento y no lo envíes de nuevo.', en_proceso: true }, { status: 409 })
    if (reclamo.tipo === 'OPERACION_INVALIDA') return NextResponse.json({ error: 'Tu pedido cambió. Revisalo y volvé a confirmar.' }, { status: 409 })
    if (reclamo.tipo === 'SIN_PROTECCION') return NextResponse.json({ error: 'No pudimos verificar tu envío. Tu pedido NO fue creado: probá de nuevo en unos segundos.', reintentable: true }, { status: 503 })
    if (reclamo.tipo === 'NUEVA') operacionReclamada = operacionId
  }

  // Libera la operación reclamada (borra su fila EN_CURSO solo si NO hay pedido: ver liberar_operacion_pedido). Se usa solo cuando está PROBADO que no se creó pedido.
  const liberarOperacion = async () => {
    if (operacionReclamada) await Promise.resolve(supabase.rpc('liberar_operacion_pedido', { p_empresa_id: empresa_id, p_operacion_id: operacionReclamada })).then(() => {}, () => {})
  }

  // ── MESA: resolver la cuenta (regla de Juan Cruz: si hay cuenta abierta con
  // saldo pendiente, el pedido SUMA a esa cuenta; si lo anterior está todo pago,
  // se cierra y se abre cuenta nueva) ──
  // ORDEN (CTO 17/11): es el ÚLTIMO efecto previo a crear_pedido_stock. Antes ya corrieron, sin tocar cuentas: validaciones, sabor agotado,
  // promos (vigencia / inválida / prorrateo) y el reclamo de operación (que resuelve EXISTENTE, DUPLICADO, EN_PROCESO, OPERACION_INVALIDA y
  // SIN_PROTECCION). El reclamo no depende de la cuenta: su huella usa sucursal, tipo, origen, número de mesa e ítems, no el id de la cuenta.
  // Los rechazos de la propia RPC (SIN_STOCK, precios, error ambiguo) ocurren DESPUÉS de este paso porque `p_mesa_cuenta_id` es parámetro de
  // crear_pedido_stock (que no se modifica). Si el rechazo PRUEBA rollback, compensarCuentaMesa (abajo) elimina la cuenta nueva vacía (M13, GO CTO 18/11).
  let mesa_cuenta_id: string | null = null
  // M13 (GO CTO 18/11): id de la cuenta que ESTA operación insertó (el que devolvió su propio INSERT). Es lo único que la compensación puede borrar.
  let cuentaNuevaId: string | null = null
  if (origen === 'MESA') {
    const { data: cuentaAbierta } = await supabase.from('mesa_cuentas')
      .select('id').eq('sucursal_id', sucursal_id).eq('numero_mesa', Number(numero_mesa))
      .eq('estado', 'abierta').order('created_at', { ascending: false }).limit(1).maybeSingle()
    if (cuentaAbierta) {
      const { data: pendiente } = await supabase.from('pedidos')
        .select('id').eq('mesa_cuenta_id', cuentaAbierta.id).eq('pagado', false).limit(1).maybeSingle()
      if (pendiente) {
        mesa_cuenta_id = cuentaAbierta.id
      } else {
        const { error: errCierre } = await supabase.from('mesa_cuentas')
          .update({ estado: 'cerrada', closed_at: new Date().toISOString() }).eq('id', cuentaAbierta.id)
        if (errCierre) {
          // M12 (GO CTO 18/11): si el cierre de la cuenta anterior falla NO se inserta la nueva (evita dos cuentas abiertas). La RPC todavía no corrió:
          // está PROBADO que no hay pedido, se libera la operación. La cuenta anterior no se reabre ni se borra (si el cierre quedó aplicado, el próximo pedido abre una nueva).
          console.error('[pedidos] M12: no se pudo cerrar la cuenta anterior de la mesa; no se abre una nueva', errCierre.message)
          await liberarOperacion()
          return NextResponse.json({ error: 'No se pudo abrir la cuenta de la mesa' }, { status: 500 })
        }
      }
    }
    if (!mesa_cuenta_id) {
      const { data: nueva, error: errCuenta } = await supabase.from('mesa_cuentas')
        .insert({ empresa_id, sucursal_id, numero_mesa: Number(numero_mesa), nombre_cliente: nombre_cliente || null })
        .select('id').single()
      if (errCuenta || !nueva) {
        // La RPC todavía no corrió: está PROBADO que no hay pedido. Se libera la operación reclamada para que el reintento no espere los 90 s.
        await liberarOperacion()
        return NextResponse.json({ error: 'No se pudo abrir la cuenta de la mesa' }, { status: 500 })
      }
      mesa_cuenta_id = nueva.id
      cuentaNuevaId = nueva.id
    }
  }

  // ── M13 · COMPENSACIÓN DE LA CUENTA DE MESA (GO CTO 18/11, ajuste final) ──
  // Solo se invoca cuando crear_pedido_stock devolvió un error que PRUEBA rollback (errorProbadoSinPedido: P0001 con nombre de la lista demostrada o
  // 40P01). Nunca ante timeout / corte / respuesta ambigua. Hace UNA sola cosa: borrar la cuenta que ESTA operación insertó, si sigue vacía.
  //  1) No hay pedido: ninguno referencia la cuenta nueva ni lleva esta operacion_id. Si la lectura falla o aparece uno, NO se toca nada.
  //  2) El DELETE lo protege la FK pedidos.mesa_cuenta_id → mesa_cuentas(id): si entre la lectura y el borrado apareció un pedido, la base lo rechaza.
  //     Se considera borrada SOLO si el DELETE no dio error y devolvió exactamente una fila; cualquier otro resultado se registra y se detiene.
  //  3) La cuenta ANTERIOR que esta operación haya cerrado NO se reabre ni se modifica (decisión CTO): queda cerrada y el próximo pedido abre una nueva.
  // La respuesta al cliente es siempre la del rechazo original; un fallo acá nunca la cambia.
  const compensarCuentaMesa = async (motivo: string) => {
    if (!cuentaNuevaId) return
    try {
      const { data: conPedido, error: e1 } = await supabase.from('pedidos').select('id').eq('mesa_cuenta_id', cuentaNuevaId).limit(1)
      if (e1 || (conPedido ?? []).length > 0) { console.error('[pedidos] M13: no se compensa (cuenta nueva con pedido o sin verificar)', cuentaNuevaId); return }
      if (operacionReclamada) {
        const { data: porOp, error: e2 } = await supabase.from('pedidos').select('id').eq('operacion_id', operacionReclamada).limit(1)
        if (e2 || (porOp ?? []).length > 0) { console.error('[pedidos] M13: no se compensa (existe pedido de esta operación o sin verificar)', operacionReclamada); return }
      }
      const { data: borradas, error: eDel } = await supabase.from('mesa_cuentas').delete().eq('id', cuentaNuevaId).select('id')
      if (eDel) { console.error('[pedidos] M13: DELETE de la cuenta nueva rechazado; se preserva el estado', cuentaNuevaId, eDel.message); return }
      if (borradas?.length !== 1) { console.error('[pedidos] M13: DELETE de la cuenta nueva devolvió', borradas?.length ?? 'null', 'filas (se esperaba 1); incidencia registrada, sin más cambios', cuentaNuevaId); return }
      console.log('[pedidos] M13: cuenta nueva vacía eliminada tras rechazo de la RPC (' + motivo + ')')
    } catch (e) {
      console.error('[pedidos] M13: fallo al compensar; se preserva el estado', e)
    }
  }

  const { data: pedido, error } = await supabase.rpc('crear_pedido_stock', {
    p_empresa_id: empresa_id,
    p_sucursal_id: sucursal_id,
    p_dispositivo_id: dispositivoIdSano,
    p_items: itemsRpc,
    p_metodo_pago: esMesa && !pago_mp ? null : metodo_pago,
    p_origen: origen,
    p_tipo_pedido: esMesa ? 'mesa' : tipo_pedido,
    p_costo_envio: Number(costo_envio),
    p_datos_delivery: datos_delivery,
    // 9c: venta manual de MOSTRADOR (no telefónica-delivery) = cargar+cobrar
    // en un acto → nace PREPARING. Telefónica (contra entrega) y mesa: intactas.
    p_estado: (esMesa && !pago_mp) || (venta_caja && tipo_pedido !== 'delivery') ? 'PREPARING' : 'PENDING_PAYMENT',
    p_codigo_retiro: codigo_retiro,
    p_mesa_cuenta_id: mesa_cuenta_id,
    p_numero_mesa: esMesa ? Number(numero_mesa) : null,
    // COBRO EN LA PUERTA (JC 29/09): un delivery en EFECTIVO nace pagado=false
    // — la plata no existe hasta que el cadete la cobra al entregar. Antes
    // "pagado nace TRUE en no-mesa" y el circuito entero mentía: caja cobraba
    // plata inexistente, el resumen la sumaba antes de tiempo y la franja
    // 💵 COBRAR del cadete jamás aparecía en pedidos reales.
    p_pagado: esMesa || (tipo_pedido === 'delivery' && metodo_pago === 'efectivo') ? false : null,
    p_nombre_cliente: esMesa
      ? (nombre_cliente || null)
      : (tipo_pedido === 'takeaway' && datos_delivery?.nombre ? datos_delivery.nombre : null),
    // v1.7: la identidad de la operación viaja a la transacción de creación (búsqueda temprana + índice único)
    p_operacion_id: operacionReclamada,
  })

  if (error || !pedido) {
    // Se libera la operación SOLO si el error PRUEBA que no se creó pedido (SQLSTATE devuelto por la base). Ante timeout,
    // error de transporte o respuesta ambigua NO se libera: el pedido pudo crearse y el reintento lo recupera por operacion_id.
    // ORDEN (GO CTO 18/11): primero la compensación de la cuenta de mesa y recién DESPUÉS se libera la operación. Mientras se verifica y se elimina la
    // cuenta nueva, la operación sigue EN_CURSO (un segundo envío de la misma operacion_id recibe EN_PROCESO y no avanza); liberarla al final permite el reintento.
    // Ambas acciones comparten la MISMA condición (rollback DEMOSTRADO): ante un resultado ambiguo no se toca la cuenta ni se libera la operación.
    if (error && errorProbadoSinPedido(error)) await compensarCuentaMesa(String(error.code ?? ''))
    if (operacionReclamada && error && errorProbadoSinPedido(error)) await liberarOperacion()
    // Rechazo limpio por falta de stock (RAISE de la RPC): 409 con el producto
    const msg = error?.message ?? ''
    if (msg.includes('SIN_STOCK:')) {
      const producto = msg.split('SIN_STOCK:')[1]?.split('\n')[0]?.trim() ?? 'un producto'
      return NextResponse.json({ error: `No queda stock de ${producto}. Sacalo del carrito e intentá de nuevo.` }, { status: 409 })
    }
    // 9d/regresión-C: la traducción humana de los rechazos de precio del ciclo C
    // (pisada por una base desactualizada en el merge de 9c — restaurada acá).
    // 409 + mensaje humano: lo que el cliente ve, y la señal que enciende el
    // re-precio automático del carrito (9d).
    if (msg.includes('PRECIO_INVALIDO:') || msg.includes('OPCION_INVALIDA:') || msg.includes('ACCESORIO_INVALIDO:') || msg.includes('CANTIDAD_INVALIDA')) {
      return NextResponse.json({ error: 'Los precios se actualizaron. Revisá tu pedido.' }, { status: 409 })
    }
    console.error('[pedidos] Error creando pedido (RPC):', error)
    // Resultado AMBIGUO (transporte, timeout, respuesta sin pedido ni error con SQLSTATE): el pedido puede existir.
    // No se libera la operación; se pide reintentar con el MISMO operacion_id y la base devuelve el pedido si ya está.
    if (!error || !errorProbadoSinPedido(error)) {
      return NextResponse.json({ error: 'No pudimos confirmar si tu pedido se creó. Probá de nuevo: si ya estaba creado, te mostramos el mismo.', reintentable: true }, { status: 503 })
    }
    return NextResponse.json({ error: error?.message ?? 'Error al crear pedido' }, { status: 500 })
  }

  // Registro auxiliar: la operación queda COMPLETADA con su pedido (si esto falla, la base igual impide el segundo pedido)
  if (operacionReclamada) {
    const pidOp = (pedido as { id?: string })?.id
    if (pidOp) await Promise.resolve(supabase.rpc('completar_operacion_pedido', { p_empresa_id: empresa_id, p_operacion_id: operacionReclamada, p_pedido_id: pidOp })).then(() => {}, e => console.error('[pedidos] completar_operacion_pedido falló:', e))
    // Limpieza oportunista y barata (por lotes, SKIP LOCKED, fuera de la lógica de compra); un fallo no afecta al pedido
    if (Math.random() < 0.02) await Promise.resolve(supabase.rpc('purgar_operaciones_pedido', { p_limite: 200 })).then(() => {}, () => {})
  }

  // v1.7: la base devolvió un pedido YA existente de esta operación (reintento tras un fallo/respuesta perdida):
  // se responde igual que el reuso del reclamo y NO se repiten los efectos posteriores a la creación.
  if ((pedido as { reutilizado?: boolean })?.reutilizado === true) {
    const { data: ex } = await supabase.from('pedidos').select('id, numero_pedido, codigo_retiro, hora_retiro').eq('id', (pedido as { id: string }).id).maybeSingle()
    if (ex) return NextResponse.json({ pedido: ex, reutilizado: true })
  }

  // ── STOCK POR SABOR EN KILOS (helado por kilo) ──
  // Post-RPC adrede: crear_pedido_stock NO se toca. Descuenta los kilos de cada sabor elegido (partes iguales) solo de los
  // sabores que tienen kilos cargados. Idempotente por pedido. Si el sabor no alcanza, la venta sale igual y se avisa.
  // Un fallo acá (o la función todavía no creada) jamás voltea el pedido.
  let avisoSabores: unknown[] = []
  try {
    const pidSab = (pedido as { id?: string })?.id
    if (pidSab) {
      // SABOR FIJO (JC 18/12): presentaciones con sabor único (ej. "Helado de Limón 1 Kg" de las promos) guardan su opción ANTES de descontar
      await aplicarSaborFijo(supabase as unknown as Db, pidSab, empresa_id)
      const { data: rs, error: eSab } = await supabase.rpc('descontar_sabores_pedido', { p_empresa: empresa_id, p_pedido: pidSab })
      if (eSab) { if (eSab.code !== 'PGRST202' && eSab.code !== '42883') console.error('[pedidos] stock de sabores no descontado (pedido intacto):', eSab.message) }
      else if (Array.isArray((rs as { faltantes?: unknown[] } | null)?.faltantes)) avisoSabores = (rs as { faltantes: unknown[] }).faltantes
    }
  } catch (e) {
    console.error('[pedidos] stock de sabores no descontado (pedido intacto):', e)
  }

  // ── V1.5 — HORA DE RETIRO (solo takeaway, ya validada) ──
  // Post-RPC adrede: la RPC de stock no se toca (regla STOP del CTO). Un fallo
  // acá degrada a "lo antes posible" — jamás voltea el pedido.
  let horaRetiroConfirmada: string | null = null
  if (tipo_pedido === 'takeaway' && hora_retiro) {
    try {
      const pedidoId = (pedido as { id?: string })?.id
      if (pedidoId) {
        const { error: eHora } = await supabase.from('pedidos').update({ hora_retiro }).eq('id', pedidoId)
        if (!eHora) horaRetiroConfirmada = String(hora_retiro)
        else console.error('[pedidos] hora_retiro no persistida (pedido intacto):', eHora)
      }
    } catch (e) {
      console.error('[pedidos] hora_retiro no persistida (pedido intacto):', e)
    }
  }

  // ── PR-DM (GO CTO 13/10, B5-a): DESCUENTO EFECTIVO EN CAJA ──
  // Server-authoritative: el pct vive en empresa_config; el browser solo
  // muestra. Se aplica SOLO al cobro de mostrador en efectivo. El total y
  // los items quedan intactos (el descuento es un dato del COBRO).
  // Corre ANTES del hook de facturación: la Edge factura total - descuento.
  if (venta_caja && tipo_pedido !== 'delivery' && metodo_pago === 'efectivo') {
    try {
      const pid = (pedido as { id?: string })?.id
      if (pid) {
        const { data: cfgDm } = await supabase.from('empresa_config')
          .select('descuento_efectivo_pct').eq('empresa_id', empresa_id).maybeSingle()
        const pct = Number(cfgDm?.descuento_efectivo_pct ?? 0)
        if (pct > 0) {
          const { data: pedRow } = await supabase.from('pedidos').select('total').eq('id', pid).single()
          const tot = Number(pedRow?.total ?? 0)
          const desc = Math.floor(tot * pct / 100)  // al peso, SIEMPRE para abajo: el descuento jamás supera el pct
          if (desc > 0) {
            await supabase.from('pedidos').update({
              descuento_cobro: desc,
              descuento_cobro_detalle: `Efectivo ${pct}%`,
            }).eq('id', pid)
          }
        }
      }
    } catch (e) {
      console.error('[pedidos] descuento efectivo no aplicado (pedido intacto):', e)
    }
  }

  // ── 9c — VENTA MANUAL: facturación al nacer (mismo hook, reubicado) ──
  if (venta_caja && tipo_pedido !== 'delivery') {
    const pid = (pedido as { id?: string })?.id
    if (pid) facturarSiCorresponde(pid).catch(() => {})
  }

  // ── FASE 4 — SNAPSHOT TRANSFERENCIA al crear ──
  // Pedido creado con método transferencia → resolver la cuenta efectiva del
  // canal y congelarla. Solo mapeo explícito graba id (en legacy no existe
  // entidad cuenta: snapshot null = comportamiento actual). Post-RPC adrede:
  // la RPC de stock no se toca; un fallo acá jamás voltea el pedido.
  if (metodo_pago === 'transferencia') {
    try {
      // Elección manual de la caja (validada arriba): manda sobre el resolver
      if (cuentaElegida) {
        const pedidoId = (pedido as { id?: string })?.id
        if (pedidoId) await supabase.from('pedidos').update({ transferencia_cuenta_id: cuentaElegida }).eq('id', pedidoId)
        throw { snapshotManual: true }
      }
      // FASE 5 fix: canal por canalDePedido() — ÚNICA fuente (el mapeo inline
      // anterior duplicaba la lógica y no conocía 'caja' → snapshot de KIOSK
      // en ventas de mostrador; cazado por el test crítico de la matriz)
      const canal = canalDePedido(esMesa ? 'mesa' : tipo_pedido)
      const res = await resolverPago(empresa_id, sucursal_id, canal, 'TRANSFERENCIA')
      if (res.ok && res.medio === 'TRANSFERENCIA' && res.cuenta?.id) {
        const pedidoId = (pedido as { id?: string })?.id
        if (pedidoId) await supabase.from('pedidos').update({ transferencia_cuenta_id: res.cuenta.id }).eq('id', pedidoId)
      }
    } catch (e) {
      if (!(e as { snapshotManual?: boolean })?.snapshotManual) console.error('[pedidos] snapshot transferencia falló (pedido intacto):', e)
    }
  }

  // ── COBRO MP EN CAJA: credencial elegida congelada en el pedido ──
  if (credencialElegida) {
    const pedidoId = (pedido as { id?: string })?.id
    if (pedidoId) await supabase.from('pedidos').update({ mp_credencial_id: credencialElegida }).eq('id', pedidoId).then(() => {}, () => {})
  }

  const pedidoId = (pedido as { id?: string } | null)?.id
  if (visitante_id && pedidoId) {
    await supabase.from('pedidos')
      .update({ visitante_id: String(visitante_id).slice(0, 80) })
      .eq('id', pedidoId).then(() => {}, () => {})
  }
  return NextResponse.json({ pedido: { ...(pedido as object), hora_retiro: horaRetiroConfirmada }, ...(avisoSabores.length ? { aviso_sabores: avisoSabores } : {}) })
}
