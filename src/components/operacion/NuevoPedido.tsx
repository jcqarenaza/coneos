'use client'

import { extrasAlFinal } from '@/lib/extras-al-final'
import { useEffect, useState, useRef, useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { Loader2, Trash2, CheckCircle, Plus, Minus, Bike } from 'lucide-react'
import { armarFilas, sumarAlCarrito } from '@/lib/agruparCarrito'

interface Dispositivo { id: string; empresa_id: string; sucursal_id: string }
interface SesionOperador { session_id: string; operador: { id: string } }
interface Categoria { id: string; nombre: string }
interface Producto { id: string; nombre: string; imagen_url: string | null; categoria_id: string; visible_delivery?: boolean; agotado?: boolean; ofrecer_al_final?: boolean }
interface Presentacion { id: string; nombre: string; precio: number; permite_opciones: boolean; opciones_min: number; opciones_max: number; producto_id: string; imagen_url: string | null }
interface Grupo { id: string; nombre: string }
interface Opcion { id: string; nombre: string; emoji: string | null; color: string | null; imagen_url: string | null; grupo_id: string; precio_adicional: number; es_novedad?: boolean; agotado?: boolean }
interface PresGrupo { presentacion_id: string; grupo_id: string }
// PROMOS V1 (E1-C caja): misma forma que devuelve /api/kiosk/catalogo
interface PromoSlotAPI { id: string; orden: number; titulo: string | null; cantidad?: number; presentaciones: string[] }
interface Promo { id: string; nombre: string; descripcion: string | null; imagen_url: string | null; precio: number; precio_regular: number | null; es_novedad?: boolean; visible_delivery?: boolean; slots: PromoSlotAPI[] }
interface PromoCtx { promo_id: string; combo_ref: string; promo_slot_id: string; promo_nombre: string; slot_titulo: string | null; precio_asignado: number }
interface ItemCarrito {
  uid: string
  presentacion_id: string
  nombre_producto: string
  nombre_presentacion: string
  precio: number
  cantidad: number
  opciones: Opcion[]
  promo_id?: string | null; combo_ref?: string | null; promo_slot_id?: string | null
}
interface DatosDelivery { nombre: string; telefono: string; direccion: string; entre_calles: string }
interface Props { dispositivo: Dispositivo; sesion: SesionOperador; onPedidoCreado: () => void }

function formatPrecio(n: number) { return `$${Number(n).toLocaleString('es-AR')}` }
function uid() { return Math.random().toString(36).substring(2) + Date.now().toString(36) }

export default function NuevoPedido({ dispositivo, sesion, onPedidoCreado }: Props) {
  const [categorias, setCategorias] = useState<Categoria[]>([])
  const [productos, setProductos] = useState<Producto[]>([])
  const [presentaciones, setPresentaciones] = useState<Presentacion[]>([])
  const [grupos, setGrupos] = useState<Grupo[]>([])
  const [opciones, setOpciones] = useState<Opcion[]>([])
  const [presGrupos, setPresGrupos] = useState<PresGrupo[]>([])
  const [promos, setPromos] = useState<Promo[]>([])
  // Asistente de combo: elección de slot (si hay variedad) + cola de sabores
  const [promoSel, setPromoSel] = useState<{ promo: Promo; combo_ref: string; idx: number; elecciones: { slot: PromoSlotAPI; pres: Presentacion; prod: Producto }[] } | null>(null)
  // V2-A: slot con cantidad > 1 — el operador reparte N unidades entre las variedades permitidas
  const [cantSel, setCantSel] = useState<Record<string, number>>({})
  const [promoCola, setPromoCola] = useState<{ pres: Presentacion; prod: Producto; ctx: PromoCtx }[]>([])
  const [promoColaIdx, setPromoColaIdx] = useState(0)
  const promoCtxActual = promoCola[promoColaIdx]?.ctx ?? null

  const [carrito, setCarrito] = useState<ItemCarrito[]>([])
  const [categoriaActiva, setCategoriaActiva] = useState<string | null>(null)
  const [productoActivo, setProductoActivo] = useState<Producto | null>(null)
  const [presentacionActiva, setPresentacionActiva] = useState<Presentacion | null>(null)
  const [opcionesSeleccionadas, setOpcionesSeleccionadas] = useState<Opcion[]>([])
  const [metodoPago, setMetodoPago] = useState('efectivo')
  // Cobro con cuenta elegida (JC 25/09): selector manual solo si hay más de
  // una opción; default = el mapeo del canal CAJA en Cobros. La elección
  // queda congelada en el pedido (informe por cuenta / multi-CUIT mañana).
  const [ctasTransfer, setCtasTransfer] = useState<{ id: string; nombre: string; alias: string | null }[]>([])
  const [credsMp, setCredsMp] = useState<{ id: string; nombre: string }[]>([])
  const [ctaSel, setCtaSel] = useState<string | null>(null)
  const [credSel, setCredSel] = useState<string | null>(null)
  // PR-DM: % de descuento por pago en efectivo (0 = sin descuento, nada visible).
  // La leyenda se refresca al volver a la pestaña (patrón "al despertar"); la
  // AUTORIDAD siempre es el server al confirmar, con el pct vigente.
  const [descEfPct, setDescEfPct] = useState(0)
  useEffect(() => {
    async function refrescarPct() {
      try {
        const r = await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'cuentas_cobro' }) })
        if (r.ok) { const d = await r.json(); setDescEfPct(Number(d.descuento_efectivo_pct ?? 0)) }
      } catch {}
    }
    const alVolver = () => { if (document.visibilityState === 'visible') refrescarPct() }
    document.addEventListener('visibilitychange', alVolver)
    return () => document.removeEventListener('visibilitychange', alVolver)
  }, [dispositivo])
  const [notas, setNotas] = useState('')

  // Delivery telefónico
  const [esDelivery, setEsDelivery] = useState(false)
  const [datosDelivery, setDatosDelivery] = useState<DatosDelivery>({ nombre: '', telefono: '', direccion: '', entre_calles: '' })
  const [costoEnvio, setCostoEnvio] = useState(0)
  const [costoEnvioConfig, setCostoEnvioConfig] = useState(0)

  const [loading, setLoading] = useState(true)
  const [guardando, setGuardando] = useState(false)
  const [exito, setExito] = useState(false)
  const [avisoSabores, setAvisoSabores] = useState<string | null>(null)   // sabores que no alcanzaron (la venta salió igual)
  const [error, setError] = useState<string | null>(null)

  // Refetch del catálogo: el endpoint es la ÚNICA verdad (condición CTO —
  // el evento Realtime solo invalida, jamás toca la UI directamente).
  const refetchCatalogo = useCallback(async (inicial = false) => {
    try {
      const catRes = await fetch(`/api/kiosk/catalogo?empresa_id=${dispositivo.empresa_id}&sucursal_id=${dispositivo.sucursal_id}&canal=operacion`)
      if (catRes.ok) {
        const cat = await catRes.json()
        setCategorias(cat.categorias ?? [])
        setProductos(cat.productos ?? [])
        setPresentaciones(cat.presentaciones ?? [])
        setGrupos(cat.grupos ?? [])
        setOpciones(cat.opciones ?? [])
        setPresGrupos(cat.presentacion_grupos ?? [])
        setPromos(cat.promociones ?? [])
        if (inicial && cat.categorias?.length) setCategoriaActiva(cat.categorias[0].id)
      }
    } catch {}  // sin red: la UI vigente sigue; el timbre reintenta
  }, [dispositivo])

  useEffect(() => {
    async function init() {
      const horaRes = await fetch(`/api/hora-argentina?sucursal_id=${dispositivo.sucursal_id}`).catch(() => null)
      await refetchCatalogo(true)
      if (horaRes?.ok) {
        const h = await horaRes.json()
        const costo = Number(h.delivery_config?.costo_envio ?? 0)
        setCostoEnvioConfig(costo)
        setCostoEnvio(costo)
      }
      // Cuentas para el selector de cobro (transferencia / MP)
      try {
        const rc = await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'cuentas_cobro' }) })
        if (rc.ok) {
          const dc = await rc.json()
          setCtasTransfer(dc.transferencias ?? [])
          setCredsMp(dc.credenciales_mp ?? [])
          setCtaSel(dc.default_transferencia ?? (dc.transferencias?.[0]?.id ?? null))
          setCredSel(dc.default_mp ?? (dc.credenciales_mp?.[0]?.id ?? null))
          setDescEfPct(Number(dc.descuento_efectivo_pct ?? 0))  // PR-DM: solo leyenda — la autoridad es el server
        }
      } catch {}
      setLoading(false)
    }
    init()
  }, [dispositivo, refetchCatalogo])

  // ── REALTIME CATÁLOGO — la caja como segundo suscriptor del libro de
  // versiones (GO CTO, criterio APB de JC: no depender de que el operador
  // se acuerde de refrescar). Reposo de caja: pedido en armado VACÍO y sin
  // estar guardando — un pedido a medias JAMÁS se toca (flag sucio espera).
  const [catalogoSucio, setCatalogoSucio] = useState(false)

  useEffect(() => {
    const supabase = createClient()
    const canal = supabase
      .channel(`catalogo-caja-${dispositivo.sucursal_id}`)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'catalogo_version', filter: `sucursal_id=eq.${dispositivo.sucursal_id}` },
        () => setCatalogoSucio(true))
      .subscribe(status => {
        if (status === 'SUBSCRIBED') setCatalogoSucio(true)  // R7: (re)conexión = puesta al día
      })
    const alDespertar = () => { if (document.visibilityState === 'visible') setCatalogoSucio(true) }  // R7b
    document.addEventListener('visibilitychange', alDespertar)
    return () => { supabase.removeChannel(canal); document.removeEventListener('visibilitychange', alDespertar) }
  }, [dispositivo.sucursal_id])

  // MANOS QUIETAS (JC 19/09): 10s sin toque/tecla además del pedido vacío —
  // el catálogo nunca cambia mientras el operador está interactuando.
  const ultimaInteraccion = useRef(Date.now())
  useEffect(() => {
    const marcar = () => { ultimaInteraccion.current = Date.now() }
    window.addEventListener('pointerdown', marcar)
    window.addEventListener('keydown', marcar)
    return () => { window.removeEventListener('pointerdown', marcar); window.removeEventListener('keydown', marcar) }
  }, [])

  useEffect(() => {
    if (!catalogoSucio) return
    const intentar = () => {
      const enReposo = carrito.length === 0 && !guardando
      if (enReposo && Date.now() - ultimaInteraccion.current > 10000) {
        setCatalogoSucio(false)
        refetchCatalogo()
      }
    }
    intentar()
    const t = setInterval(intentar, 3000)
    return () => clearInterval(t)
  }, [catalogoSucio, carrito.length, guardando, refetchCatalogo])

  // Grupos de accesorios (por nombre, igual que kiosk)
  const grupoIdsAccesorios = new Set(grupos.filter(g => g.nombre.toLowerCase().includes('accesorio')).map(g => g.id))
  const accesorios = opciones.filter(op => grupoIdsAccesorios.has(op.grupo_id) && (op.precio_adicional ?? 0) > 0)

  // Productos «Ofrecer al final»: al tocarlos entran como producto normal (descuentan su stock)
  const extras = extrasAlFinal({ productos, presentaciones })
  function agregarExtra(presentacionId: string) {
    const pres = presentaciones.find(x => x.id === presentacionId)
    const prod = productos.find(x => x.id === pres?.producto_id)
    if (pres && prod) agregarItem(pres, prod, [])
  }

  // FIX bug sabores: solo opciones de los grupos vinculados a la presentación
  // (antes se listaban TODAS las opciones y se mezclaban toppings con sabores)
  function opcionesDePresentacion(pres: Presentacion): Opcion[] {
    const gruposDePres = new Set(presGrupos.filter(pg => pg.presentacion_id === pres.id).map(pg => pg.grupo_id))
    if (gruposDePres.size > 0) return opciones.filter(op => gruposDePres.has(op.grupo_id))
    // Fallback si la presentación no tiene grupos vinculados: todo menos accesorios
    return opciones.filter(op => !grupoIdsAccesorios.has(op.grupo_id))
  }

  // ── PROMOS V1 (caja) ─────────────────────────────────────────────
  function presDeSlot(slot: PromoSlotAPI): { pres: Presentacion; prod: Producto }[] {
    const ids = new Set(slot.presentaciones)
    return presentaciones.filter(p => ids.has(p.id))
      .map(pres => ({ pres, prod: productos.find(pr => pr.id === pres.producto_id) }))
      .filter((x): x is { pres: Presentacion; prod: Producto } => !!x.prod)
  }

  function nuevoComboRef(): string {
    try { return crypto.randomUUID() } catch { return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}` }
  }

  function iniciarPromo(promo: Promo) {
    avanzarPromo({ promo, combo_ref: nuevoComboRef(), idx: 0, elecciones: [] })
  }

  function avanzarPromo(sel: { promo: Promo; combo_ref: string; idx: number; elecciones: { slot: PromoSlotAPI; pres: Presentacion; prod: Producto }[] }) {
    const slots = [...sel.promo.slots].sort((a, b) => a.orden - b.orden)
    let { idx } = sel
    const elecciones = [...sel.elecciones]
    while (idx < slots.length) {
      const permitidas = presDeSlot(slots[idx])
      if (permitidas.length === 0) { setPromoSel(null); setError('La promo tiene un componente sin productos disponibles.'); return }
      const cantSlot = Math.max(1, Number(slots[idx].cantidad ?? 1))
      if (permitidas.length === 1) { for (let k = 0; k < cantSlot; k++) elecciones.push({ slot: slots[idx], ...permitidas[0] }); idx++; continue }
      setCantSel({})
      setPromoSel({ ...sel, idx, elecciones })
      return
    }
    setPromoSel(null)
    encolarPromo(sel.promo, sel.combo_ref, elecciones)
  }

  function elegirSlot(pres: Presentacion, prod: Producto) {
    if (!promoSel) return
    const slots = [...promoSel.promo.slots].sort((a, b) => a.orden - b.orden)
    avanzarPromo({ ...promoSel, idx: promoSel.idx + 1, elecciones: [...promoSel.elecciones, { slot: slots[promoSel.idx], pres, prod }] })
  }

  // V2-A: confirma el reparto de N unidades de un slot con cantidad > 1
  function confirmarSlotMulti() {
    if (!promoSel) return
    const slots = [...promoSel.promo.slots].sort((a, b) => a.orden - b.orden)
    const slot = slots[promoSel.idx]
    const nuevas: { slot: PromoSlotAPI; pres: Presentacion; prod: Producto }[] = []
    presDeSlot(slot).forEach(({ pres, prod }) => { for (let k = 0; k < (cantSel[pres.id] ?? 0); k++) nuevas.push({ slot, pres, prod }) })
    if (nuevas.length !== Math.max(1, Number(slot.cantidad ?? 1))) return
    avanzarPromo({ ...promoSel, idx: promoSel.idx + 1, elecciones: [...promoSel.elecciones, ...nuevas] })
  }

  // Con opciones → cola de sabores (reutiliza el panel de siempre); sin opciones → directo
  function encolarPromo(promo: Promo, combo_ref: string, elecciones: { slot: PromoSlotAPI; pres: Presentacion; prod: Producto }[]) {
    const cola: { pres: Presentacion; prod: Producto; ctx: PromoCtx }[] = []
    elecciones.forEach((e, i) => {
      const ctx: PromoCtx = { promo_id: promo.id, combo_ref, promo_slot_id: e.slot.id, promo_nombre: promo.nombre, slot_titulo: e.slot.titulo, precio_asignado: i === 0 ? Number(promo.precio) : 0 }
      if (e.pres.permite_opciones) cola.push({ pres: e.pres, prod: e.prod, ctx })
      else agregarItem(e.pres, e.prod, [], ctx)
    })
    if (cola.length > 0) {
      setPromoCola(cola); setPromoColaIdx(0)
      setProductoActivo(cola[0].prod); setPresentacionActiva(cola[0].pres); setOpcionesSeleccionadas([])
    }
  }

  function avanzarColaPromo() {
    const sig = promoColaIdx + 1
    if (sig < promoCola.length) {
      setPromoColaIdx(sig)
      setProductoActivo(promoCola[sig].prod); setPresentacionActiva(promoCola[sig].pres); setOpcionesSeleccionadas([])
    } else {
      setPromoCola([]); setPromoColaIdx(0)
      setPresentacionActiva(null); setProductoActivo(null); setOpcionesSeleccionadas([])
    }
  }

  function cancelarPromo() {
    if (promoCtxActual) setCarrito(prev => prev.filter(i => i.combo_ref !== promoCtxActual.combo_ref))
    setPromoSel(null); setPromoCola([]); setPromoColaIdx(0)
    setPresentacionActiva(null); setProductoActivo(null); setOpcionesSeleccionadas([])
  }
  // ── fin PROMOS V1 ────────────────────────────────────────────────

  function seleccionarPresentacion(p: Presentacion, prod: Producto) {
    setProductoActivo(prod)
    setOpcionesSeleccionadas([])
    if (p.permite_opciones) { setPresentacionActiva(p) }
    else {
      // Sin opciones: directo al carrito
      agregarItem(p, prod, [])
    }
  }

  function toggleOpcion(op: Opcion) {
    if (!presentacionActiva) return
    const ya = opcionesSeleccionadas.find(o => o.id === op.id)
    if (ya) { setOpcionesSeleccionadas(prev => prev.filter(o => o.id !== op.id)) }
    else { if (opcionesSeleccionadas.length >= presentacionActiva.opciones_max) return; setOpcionesSeleccionadas(prev => [...prev, op]) }
  }

  function agregarItem(pres: Presentacion, prod: Producto, ops: Opcion[], ctx?: PromoCtx) {
    const adic = ops.reduce((a, op) => a + Number(op.precio_adicional ?? 0), 0)
    setCarrito(prev => ctx ? [...prev, {
      uid: uid(), presentacion_id: pres.id,
      nombre_producto: `🎁 ${ctx.promo_nombre}`,
      nombre_presentacion: `${ctx.slot_titulo ? ctx.slot_titulo + ': ' : ''}${prod.nombre} ${pres.nombre}`,
      precio: ctx.precio_asignado + adic, cantidad: 1, opciones: ops,
      promo_id: ctx.promo_id, combo_ref: ctx.combo_ref, promo_slot_id: ctx.promo_slot_id,
    }] : sumarAlCarrito(prev, {
      uid: uid(), presentacion_id: pres.id,
      nombre_producto: prod.nombre, nombre_presentacion: pres.nombre,
      precio: pres.precio, cantidad: 1, opciones: ops,
    }))
    if (!ctx) { setPresentacionActiva(null); setProductoActivo(null); setOpcionesSeleccionadas([]) }
  }

  function confirmarConOpciones() {
    if (!presentacionActiva || !productoActivo) return
    if (opcionesSeleccionadas.length < presentacionActiva.opciones_min) return
    if (promoCtxActual) {
      agregarItem(presentacionActiva, productoActivo, opcionesSeleccionadas, promoCtxActual)
      avanzarColaPromo()
    } else {
      agregarItem(presentacionActiva, productoActivo, opcionesSeleccionadas)
    }
  }

  function agregarAccesorio(acc: Opcion) {
    setCarrito(prev => {
      const existente = prev.find(i => i.presentacion_id === '' && i.nombre_presentacion === acc.nombre.replace(/^Toppings?\s+/i, ''))
      if (existente) return prev.map(i => i.uid === existente.uid ? { ...i, cantidad: i.cantidad + 1 } : i)
      return [...prev, {
        uid: uid(), presentacion_id: '',
        nombre_producto: 'Accesorios',
        nombre_presentacion: acc.nombre.replace(/^Toppings?\s+/i, ''),
        precio: acc.precio_adicional, cantidad: 1, opciones: [],
      }]
    })
  }

  function cambiarCantidad(id: string, delta: number) {
    setCarrito(prev => {
      // PROMOS V1: un combo no cambia de cantidad — quitar quita el grupo entero
      const item = prev.find(i => i.uid === id)
      if (item?.combo_ref) {
        if (delta < 0) return prev.filter(i => i.combo_ref !== item.combo_ref)
        return prev
      }
      return prev.map(i => i.uid === id ? { ...i, cantidad: Math.max(0, i.cantidad + delta) } : i).filter(i => i.cantidad > 0)
    })
  }

  const subtotal = carrito.reduce((acc, item) => acc + item.precio * item.cantidad, 0)
  const total = subtotal + (esDelivery ? Number(costoEnvio) : 0)
  // PR-DM: leyenda del descuento efectivo (solo mostrador; el server lo persiste)
  const descEfectivo = !esDelivery && metodoPago === 'efectivo' && descEfPct > 0 ? Math.floor(total * descEfPct / 100) : 0
  const deliveryValido = !esDelivery || (datosDelivery.nombre.trim() && datosDelivery.telefono.trim() && datosDelivery.direccion.trim())

  async function confirmarPedido() {
    if (!carrito.length || !deliveryValido) return
    setGuardando(true); setError(null)
    const items = carrito.map(item => ({
      presentacion_id: item.presentacion_id,
      nombre_producto_snap: item.nombre_producto,
      nombre_presentacion_snap: item.nombre_presentacion,
      precio_snap: item.precio,
      cantidad: item.cantidad,
      promo_id: item.promo_id ?? null, combo_ref: item.combo_ref ?? null, promo_slot_id: item.promo_slot_id ?? null,
      opciones: item.opciones.map(op => ({ opcion_id: op.id, nombre_snap: op.nombre, emoji_snap: op.emoji, color_snap: op.color })),
    }))
    const res = await fetch('/api/pedidos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        empresa_id: dispositivo.empresa_id, sucursal_id: dispositivo.sucursal_id,
        dispositivo_id: dispositivo.id, session_id: sesion.session_id,
        items, metodo_pago: metodoPago, notas: notas || null,
        // Cuenta elegida: viaja solo si hay más de una (con una sola, el
        // server resuelve por config como siempre — inercia total)
        ...(metodoPago === 'transferencia' && ctasTransfer.length > 1 && ctaSel ? { cuenta_transferencia_id: ctaSel } : {}),
        ...(metodoPago === 'mp' && credsMp.length > 1 && credSel ? { mp_credencial_id: credSel } : {}),
        venta_caja: true, // 9c: mostrador nace cobrado→PREPARING; telefónica (delivery) sigue su flujo
        ...(esDelivery ? {
          tipo_pedido: 'delivery',
          costo_envio: Number(costoEnvio),
          datos_delivery: {
            nombre: datosDelivery.nombre.trim(), telefono: datosDelivery.telefono.trim(),
            direccion: datosDelivery.direccion.trim(), entre_calles: datosDelivery.entre_calles.trim() || null,
          },
        } : {}),
      }),
    })
    setGuardando(false)
    if (res.ok) {
      const ok = await res.json().catch(() => null) as { aviso_sabores?: { sabor?: string; pedido_kg?: number; descontado_kg?: number }[] } | null
      const faltan = (ok?.aviso_sabores ?? []).map(f => `${f.sabor ?? 'Un sabor'} (faltaban ${Math.max(0, Number(f.pedido_kg ?? 0) - Number(f.descontado_kg ?? 0)).toLocaleString('es-AR', { maximumFractionDigits: 3 })} kg)`)
      setAvisoSabores(faltan.length ? `Se quedó sin kilos: ${faltan.join(', ')}. Revisá el stock de sabores.` : null)
      setExito(true); setCarrito([]); setNotas(''); setEsDelivery(false)
      setDatosDelivery({ nombre: '', telefono: '', direccion: '', entre_calles: '' })
      setCostoEnvio(costoEnvioConfig)
      setTimeout(() => { setExito(false); setAvisoSabores(null); onPedidoCreado() }, faltan.length ? 6000 : 1500)
    } else {
      const d = await res.json().catch(() => null)
      setError(d?.error ?? 'Error al crear el pedido')
    }
  }

  // Canal DELIVERY (JC 12/11): si el pedido es de delivery, la caja ofrece solo lo
  // que está habilitado para delivery (el mostrador sigue viendo todo, como siempre).
  const productosDelCanal = esDelivery ? productos.filter(p => p.visible_delivery !== false) : productos
  const categoriasVisibles = esDelivery ? categorias.filter(c => productosDelCanal.some(p => p.categoria_id === c.id)) : categorias
  const promosVisibles = esDelivery ? promos.filter(pr => pr.visible_delivery !== false) : promos
  const categoriaMostrada = categoriasVisibles.some(c => c.id === categoriaActiva) ? categoriaActiva : (categoriasVisibles[0]?.id ?? null)
  const productosFiltrados = productosDelCanal.filter(p => p.categoria_id === categoriaMostrada)

  if (loading) return <div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-neutral-200" /></div>
  if (exito) return (
    <div className="flex flex-col items-center justify-center h-64 gap-3">
      <CheckCircle className="h-12 w-12 text-green-500" />
      <p className="text-neutral-700 text-lg font-bold">¡Pedido creado!</p>
      {avisoSabores && <p className="max-w-md text-center text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-4 py-2">{avisoSabores}</p>}
    </div>
  )

  const opcionesVisibles = presentacionActiva ? opcionesDePresentacion(presentacionActiva) : []

  return (
    <div className="flex h-full overflow-hidden">
      {/* Catálogo */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {promosVisibles.length > 0 && (
          <div className="flex gap-2 px-3 pt-3 bg-white overflow-x-auto">
            {promosVisibles.map(promo => (
              <button key={promo.id} onClick={() => iniciarPromo(promo)}
                className="flex items-center gap-2 px-3 py-1.5 rounded-xl border border-neutral-800 text-sm font-semibold whitespace-nowrap bg-white hover:bg-neutral-50 transition-colors active:scale-98">
                🎁 {promo.nombre}
                {promo.precio_regular != null && Number(promo.precio_regular) > Number(promo.precio) && (
                  <span className="text-neutral-400 line-through text-xs">{formatPrecio(Number(promo.precio_regular))}</span>
                )}
                <span className="font-black">{formatPrecio(Number(promo.precio))}</span>
              </button>
            ))}
          </div>
        )}
        <div className="flex gap-2 p-3 border-b border-neutral-100 bg-white overflow-x-auto">
          {categoriasVisibles.map(cat => (
            <button key={cat.id} onClick={() => { setCategoriaActiva(cat.id); setPresentacionActiva(null) }}
              className={`px-4 py-2 rounded-xl text-sm font-semibold whitespace-nowrap transition-colors ${categoriaMostrada === cat.id ? 'bg-neutral-800 text-white' : 'bg-neutral-100 text-neutral-500 hover:bg-neutral-200'}`}>
              {cat.nombre}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {promoSel ? (() => {
            const slots = [...promoSel.promo.slots].sort((a, b) => a.orden - b.orden)
            const slot = slots[promoSel.idx]
            const cantSlot = Math.max(1, Number(slot.cantidad ?? 1))
            const totalSel = Object.values(cantSel).reduce((x, y) => x + y, 0)
            return (
              <div>
                <div className="flex items-center justify-between mb-4">
                  <div>
                    <p className="text-neutral-800 font-bold">🎁 {promoSel.promo.nombre}</p>
                    <p className="text-neutral-400 text-sm">{slot.titulo || 'Elegí el producto'} · paso {promoSel.idx + 1} de {slots.length}</p>
                  </div>
                  <button onClick={cancelarPromo} className="text-neutral-400 text-sm hover:text-neutral-600 transition-colors">✕ Cancelar promo</button>
                </div>
                {cantSlot > 1 ? (
                  <>
                    <p className="text-sm font-semibold text-neutral-700 mb-3">Elegí {cantSlot} · llevás {totalSel} de {cantSlot}</p>
                    <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
                      {presDeSlot(slot).map(({ pres, prod }) => {
                        const n = cantSel[pres.id] ?? 0
                        return (
                          <div key={pres.id} className="flex items-center gap-2.5 p-3 bg-white rounded-xl border border-neutral-100">
                            {(pres.imagen_url || prod.imagen_url)
                              ? <img src={pres.imagen_url ?? prod.imagen_url!} alt={prod.nombre} className="w-12 h-12 object-cover rounded-lg flex-shrink-0 bg-neutral-50" />
                              : <span className="w-10 h-10 rounded-lg bg-neutral-50 flex items-center justify-center text-xl flex-shrink-0">🍦</span>}
                            <div className="min-w-0 flex-1">
                              <p className="text-neutral-800 font-bold text-sm leading-tight truncate">{prod.nombre}</p>
                              <p className="text-neutral-400 text-xs truncate">{pres.nombre}</p>
                            </div>
                            <div className="flex items-center gap-1.5 flex-shrink-0">
                              <button onClick={() => setCantSel(prev => ({ ...prev, [pres.id]: Math.max(0, (prev[pres.id] ?? 0) - 1) }))} disabled={n === 0}
                                className="w-7 h-7 rounded-full bg-neutral-100 text-neutral-600 font-bold disabled:opacity-30">−</button>
                              <span className="w-5 text-center font-black text-neutral-800 text-sm">{n}</span>
                              <button onClick={() => setCantSel(prev => ({ ...prev, [pres.id]: (prev[pres.id] ?? 0) + 1 }))} disabled={totalSel >= cantSlot}
                                className="w-7 h-7 rounded-full bg-neutral-800 text-white font-bold disabled:opacity-30">+</button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                    <button onClick={confirmarSlotMulti} disabled={totalSel !== cantSlot}
                      className="mt-4 w-full md:w-auto md:px-10 py-3 rounded-xl bg-neutral-800 text-white font-bold disabled:opacity-40">
                      {totalSel === cantSlot ? 'Confirmar' : `Faltan ${cantSlot - totalSel}`}
                    </button>
                  </>
                ) : (
                <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
                  {presDeSlot(slot).map(({ pres, prod }) => (
                    <button key={pres.id} onClick={() => elegirSlot(pres, prod)}
                      className="flex items-center gap-2.5 p-3 bg-white rounded-xl border border-neutral-100 hover:border-neutral-200 hover:shadow-sm transition-all text-left active:scale-98">
                      {(pres.imagen_url || prod.imagen_url)
                        ? <img src={pres.imagen_url ?? prod.imagen_url!} alt={prod.nombre} className="w-12 h-12 object-cover rounded-lg flex-shrink-0 bg-neutral-50" />
                        : <span className="w-10 h-10 rounded-lg bg-neutral-50 flex items-center justify-center text-xl flex-shrink-0">🍦</span>}
                      <div className="min-w-0 flex-1">
                        <p className="text-neutral-800 font-bold text-sm leading-tight truncate">{prod.nombre}</p>
                        <p className="text-neutral-400 text-xs truncate">{pres.nombre}</p>
                      </div>
                    </button>
                  ))}
                </div>
                )}
              </div>
            )
          })() : !presentacionActiva ? (
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
              {[...productosFiltrados].sort((x, y) => Number(!!x.agotado) - Number(!!y.agotado)).map(prod => {
                const pres = presentaciones.filter(p => p.producto_id === prod.id)
                return pres.map(p => {
                  const img = p.imagen_url || prod.imagen_url
                  // Compacto SIEMPRE (JC 19/09): la foto como miniatura, no banner —
                  // en caja rinde la densidad, la foto grande vive en el kiosk.
                  // (re-aplicado sobre la versión Realtime: el zip anterior lo había
                  // pisado por partir de un archivo base viejo — error declarado)
                  return img ? (
                    <button key={p.id} onClick={() => seleccionarPresentacion(p, prod)}
                      className={`flex items-center gap-2.5 p-3 bg-white rounded-xl border border-neutral-100 hover:border-neutral-200 hover:shadow-sm transition-all text-left active:scale-98 ${prod.agotado ? '[&_img]:blur-[2px] [&_img]:opacity-60 [&_.text-xl]:blur-[2px] [&_.text-xl]:opacity-60' : ''}`}>
                      <img src={img} alt={prod.nombre} className="w-12 h-12 object-cover rounded-lg flex-shrink-0 bg-neutral-50" />
                      <div className="min-w-0 flex-1">
                        <p className="text-neutral-800 font-bold text-sm leading-tight truncate">{prod.nombre}{prod.agotado && <span className="ml-1.5 text-[9px] font-black text-white bg-red-500 px-1.5 py-0.5 rounded-full align-middle">AGOTADO</span>}</p>
                        <p className="text-neutral-400 text-xs truncate">{p.nombre}</p>
                        <p className="text-neutral-700 font-black text-sm mt-0.5">{formatPrecio(p.precio)}</p>
                      </div>
                    </button>
                  ) : (
                    <button key={p.id} onClick={() => seleccionarPresentacion(p, prod)}
                      className={`flex items-center gap-2.5 p-3 bg-white rounded-xl border border-neutral-100 hover:border-neutral-200 hover:shadow-sm transition-all text-left active:scale-98 ${prod.agotado ? '[&_img]:blur-[2px] [&_img]:opacity-60 [&_.text-xl]:blur-[2px] [&_.text-xl]:opacity-60' : ''}`}>
                      <span className="w-10 h-10 rounded-lg bg-neutral-50 flex items-center justify-center text-xl flex-shrink-0">🍦</span>
                      <div className="min-w-0 flex-1">
                        <p className="text-neutral-800 font-bold text-sm leading-tight truncate">{prod.nombre}{prod.agotado && <span className="ml-1.5 text-[9px] font-black text-white bg-red-500 px-1.5 py-0.5 rounded-full align-middle">AGOTADO</span>}</p>
                        <p className="text-neutral-400 text-xs truncate">{p.nombre}</p>
                        <p className="text-neutral-700 font-black text-sm mt-0.5">{formatPrecio(p.precio)}</p>
                      </div>
                    </button>
                  )
                })
              })}
            </div>
          ) : (
            <div>
              <div className="flex items-center justify-between mb-4">
                <div>
                  <p className="text-neutral-800 font-bold">{promoCtxActual && '🎁 '}{productoActivo?.nombre} — {presentacionActiva.nombre}{promoCtxActual?.slot_titulo ? ` (${promoCtxActual.slot_titulo})` : ''}</p>
                  <p className="text-neutral-400 text-sm">Elegí {presentacionActiva.opciones_min}–{presentacionActiva.opciones_max} sabores ({opcionesSeleccionadas.length}/{presentacionActiva.opciones_max}){promoCtxActual && promoCola.length > 1 ? ` · componente ${promoColaIdx + 1} de ${promoCola.length}` : ''}</p>
                </div>
                {promoCtxActual
                  ? <button onClick={cancelarPromo} className="text-neutral-400 text-sm hover:text-neutral-600 transition-colors">✕ Cancelar promo</button>
                  : <button onClick={() => { setPresentacionActiva(null); setOpcionesSeleccionadas([]) }}
                      className="text-neutral-400 text-sm hover:text-neutral-600 transition-colors">← Volver</button>}
              </div>
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-2 mb-4">
                {[...opcionesVisibles].sort((a, b) => (a.agotado === true ? 1 : 0) - (b.agotado === true ? 1 : 0) || (b.es_novedad === true ? 1 : 0) - (a.es_novedad === true ? 1 : 0)).map(op => {
                  const sel = opcionesSeleccionadas.find(o => o.id === op.id)
                  const maxAlcanzado = opcionesSeleccionadas.length >= presentacionActiva.opciones_max
                  return (
                    <button key={op.id} onClick={() => toggleOpcion(op)} disabled={(!sel && maxAlcanzado) || (op.agotado === true && !sel)}
                      className={`flex items-center gap-2 p-3 rounded-xl border transition-all text-left ${sel ? 'border-neutral-800 bg-neutral-50' : 'border-neutral-200 bg-white hover:border-neutral-300'} ${op.agotado === true && !sel ? 'disabled:opacity-100 [&_img]:blur-[2px] [&_img]:opacity-60 [&_.text-xl]:blur-[2px] [&_.text-xl]:opacity-60' : 'disabled:opacity-30'} active:scale-98`}>
                      {op.imagen_url
                        ? <img src={op.imagen_url} alt={op.nombre} className="w-8 h-8 object-cover rounded-lg flex-shrink-0" />
                        : <span className="text-xl">{op.emoji || '🍦'}</span>
                      }
                      <span className="text-neutral-700 text-sm font-semibold">{op.nombre}{op.agotado === true && <span className="ml-1.5 text-[9px] font-black text-white bg-red-500 px-1.5 py-0.5 rounded-full align-middle">AGOTADO</span>}{op.es_novedad === true && <span className="ml-1.5 text-[9px] font-black text-white bg-neutral-800 px-1.5 py-0.5 rounded-full align-middle">NUEVO</span>}</span>
                    </button>
                  )
                })}
              </div>
              <button onClick={confirmarConOpciones}
                disabled={opcionesSeleccionadas.length < presentacionActiva.opciones_min}
                className="w-full py-3 bg-neutral-800 text-white rounded-xl font-bold disabled:opacity-40 hover:bg-neutral-700 transition-colors">
                {promoCtxActual
                  ? (promoColaIdx < promoCola.length - 1 ? 'Confirmar y siguiente →' : `Agregar promo — ${formatPrecio(Number(promos.find(pr => pr.id === promoCtxActual.promo_id)?.precio ?? 0))}`)
                  : <>Agregar — {formatPrecio(presentacionActiva.precio)}</>}
              </button>
            </div>
          )}

          {/* Accesorios: siempre a mano abajo del catálogo */}
          {!presentacionActiva && (accesorios.length > 0 || extras.length > 0) && (
            <div className="mt-6">
              <p className="text-neutral-500 font-bold text-xs uppercase tracking-wide mb-2">Accesorios</p>
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-2">
                {[...accesorios, ...extras].map(acc => (
                  <button key={acc.id} onClick={() => 'presentacion_id' in acc ? agregarExtra(acc.presentacion_id) : agregarAccesorio(acc)}
                    className="flex items-center gap-2.5 p-2.5 bg-white rounded-xl border border-neutral-100 hover:border-neutral-200 transition-all text-left active:scale-98">
                    {acc.imagen_url
                      ? <img src={acc.imagen_url} alt={acc.nombre} className="w-9 h-9 object-cover rounded-lg" />
                      : <span className="w-9 h-9 rounded-lg bg-neutral-50 flex items-center justify-center text-lg">{acc.emoji ?? '🍒'}</span>
                    }
                    <div className="min-w-0">
                      <p className="text-neutral-700 text-xs font-semibold truncate">{acc.nombre.replace(/^Toppings?\s+/i, '')}</p>
                      <p className="text-neutral-400 text-xs">+{formatPrecio(acc.precio_adicional)}</p>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Carrito */}
      <div className="w-80 border-l border-neutral-100 bg-white flex flex-col shadow-sm">
        <div className="p-4 border-b border-neutral-50 flex items-center justify-between">
          <p className="text-neutral-700 font-bold">Pedido</p>
          <button onClick={() => setEsDelivery(v => !v)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition-colors ${esDelivery ? 'bg-violet-600 text-white' : 'bg-neutral-100 text-neutral-500 hover:bg-neutral-200'}`}>
            <Bike className="h-3.5 w-3.5" /> Delivery
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {carrito.length === 0 ? (
            <p className="text-neutral-300 text-sm text-center py-10">Sin items</p>
          ) : armarFilas(carrito).map(fila => fila.tipo === 'combo' ? (
            <div key={fila.ref} className="bg-neutral-50 rounded-xl p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-neutral-700 text-sm font-bold">🎁 {fila.nombre}</p>
                  {fila.lineas.map((l, k) => (
                    <p key={k} className="text-neutral-400 text-xs">
                      {l.grupo && `${l.grupo}: `}<span className="font-semibold text-neutral-600">{l.n > 1 ? `${l.n}× ` : ''}{l.nombre}</span>{l.opciones && ` · ${l.opciones}`}
                    </p>
                  ))}
                  <p className="text-neutral-700 text-sm font-bold mt-1">{formatPrecio(fila.precio)}</p>
                </div>
                <button onClick={() => cambiarCantidad(fila.primero.uid, -1)}
                  className="w-7 h-7 flex items-center justify-center bg-white border border-neutral-200 rounded-lg text-red-400 active:bg-neutral-100 flex-shrink-0">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ) : (() => { const item = fila.item; return (
            <div key={item.uid} className="bg-neutral-50 rounded-xl p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-neutral-700 text-sm font-bold">{item.nombre_producto}</p>
                  <p className="text-neutral-400 text-xs">{item.nombre_presentacion}</p>
                  {item.opciones.length > 0 && <p className="text-neutral-400 text-xs mt-0.5">{item.opciones.map(o => o.nombre).join(', ')}</p>}
                  <p className="text-neutral-700 text-sm font-bold mt-1">{formatPrecio(item.precio * item.cantidad)}</p>
                </div>
                <div className="flex items-center gap-0 bg-white border border-neutral-200 rounded-lg overflow-hidden flex-shrink-0">
                  <button onClick={() => cambiarCantidad(item.uid, -1)}
                    className="w-7 h-7 flex items-center justify-center text-neutral-500 active:bg-neutral-100">
                    {item.cantidad === 1 ? <Trash2 className="h-3.5 w-3.5 text-red-400" /> : <Minus className="h-3.5 w-3.5" />}
                  </button>
                  <span className="w-6 text-center font-bold text-neutral-800 text-xs">{item.cantidad}</span>
                  <button onClick={() => cambiarCantidad(item.uid, 1)}
                    className="w-7 h-7 flex items-center justify-center text-neutral-500 active:bg-neutral-100">
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ) })())}

          {/* Datos delivery */}
          {esDelivery && (
            <div className="bg-violet-50 border border-violet-100 rounded-xl p-3 space-y-2">
              <p className="text-violet-700 text-xs font-bold flex items-center gap-1"><Bike className="h-3.5 w-3.5" /> Datos de entrega</p>
              <input value={datosDelivery.nombre} onChange={e => setDatosDelivery({ ...datosDelivery, nombre: e.target.value })} placeholder="Nombre *"
                className="w-full bg-white border border-violet-100 text-neutral-700 text-sm rounded-lg px-3 py-2 placeholder-neutral-300 focus:outline-none focus:border-violet-300" />
              <input value={datosDelivery.telefono} onChange={e => setDatosDelivery({ ...datosDelivery, telefono: e.target.value })} placeholder="Teléfono *"
                className="w-full bg-white border border-violet-100 text-neutral-700 text-sm rounded-lg px-3 py-2 placeholder-neutral-300 focus:outline-none focus:border-violet-300" />
              <input value={datosDelivery.direccion} onChange={e => setDatosDelivery({ ...datosDelivery, direccion: e.target.value })} placeholder="Dirección *"
                className="w-full bg-white border border-violet-100 text-neutral-700 text-sm rounded-lg px-3 py-2 placeholder-neutral-300 focus:outline-none focus:border-violet-300" />
              <input value={datosDelivery.entre_calles} onChange={e => setDatosDelivery({ ...datosDelivery, entre_calles: e.target.value })} placeholder="Entre calles"
                className="w-full bg-white border border-violet-100 text-neutral-700 text-sm rounded-lg px-3 py-2 placeholder-neutral-300 focus:outline-none focus:border-violet-300" />
              <div className="flex items-center gap-2">
                <span className="text-violet-700 text-xs font-semibold">Envío</span>
                <input type="number" min={0} value={costoEnvio} onChange={e => setCostoEnvio(Number(e.target.value))}
                  className="w-24 bg-white border border-violet-100 text-neutral-700 text-sm rounded-lg px-3 py-1.5 focus:outline-none focus:border-violet-300" />
              </div>
            </div>
          )}
        </div>

        {carrito.length > 0 && (
          <div className="p-4 border-t border-neutral-50 space-y-3">
            <div className="flex gap-2">
              {['efectivo', 'debito', 'credito', 'transferencia', 'mp'].map(m => (
                <button key={m} onClick={() => setMetodoPago(m)}
                  className={`flex-1 py-2 rounded-xl text-xs font-bold transition-colors capitalize ${metodoPago === m ? 'bg-neutral-800 text-white' : 'bg-neutral-100 text-neutral-500 hover:bg-neutral-200'}`}>
                  {m === 'efectivo' ? '💵 Efectivo' : m === 'debito' ? '💳 Débito' : m === 'credito' ? '💳 Crédito' : m === 'transferencia' ? '🏦 Transfer' : '📱 MP'}
                </button>
              ))}
            </div>
            {metodoPago === 'transferencia' && ctasTransfer.length > 1 && (
              <div className="flex gap-2 flex-wrap items-center">
                <span className="text-xs text-neutral-400 font-semibold">Entra en:</span>
                {ctasTransfer.map(c => (
                  <button key={c.id} onClick={() => setCtaSel(c.id)}
                    className={`px-3 py-1.5 rounded-full text-xs font-bold transition-colors ${ctaSel === c.id ? 'bg-blue-600 text-white' : 'bg-blue-50 text-blue-700 hover:bg-blue-100'}`}>
                    🏦 {c.nombre}
                  </button>
                ))}
              </div>
            )}
            {metodoPago === 'mp' && credsMp.length > 1 && (
              <div className="flex gap-2 flex-wrap items-center">
                <span className="text-xs text-neutral-400 font-semibold">Entra en:</span>
                {credsMp.map(c => (
                  <button key={c.id} onClick={() => setCredSel(c.id)}
                    className={`px-3 py-1.5 rounded-full text-xs font-bold transition-colors ${credSel === c.id ? 'bg-sky-600 text-white' : 'bg-sky-50 text-sky-700 hover:bg-sky-100'}`}>
                    📱 {c.nombre}
                  </button>
                ))}
              </div>
            )}
            <input value={notas} onChange={e => setNotas(e.target.value)} placeholder="Notas..."
              className="w-full bg-neutral-50 border border-neutral-200 text-neutral-700 text-sm rounded-xl px-3 py-2 placeholder-neutral-300 focus:outline-none focus:border-neutral-300" />
            {esDelivery && (
              <div className="flex justify-between items-center text-sm">
                <span className="text-neutral-400">Subtotal + envío</span>
                <span className="text-neutral-500 font-semibold">{formatPrecio(subtotal)} + {formatPrecio(Number(costoEnvio))}</span>
              </div>
            )}
            <div className="flex justify-between items-center">
              <span className="text-neutral-400 text-sm">Total</span>
              <span className="text-neutral-800 font-black text-xl">{formatPrecio(total)}</span>
            </div>
            {descEfectivo > 0 && (
            <div className="flex items-center justify-between -mt-1 mb-1">
              <span className="text-green-600 text-xs font-semibold">💵 Descuento efectivo {descEfPct}%</span>
              <span className="text-green-600 text-sm font-bold">−{formatPrecio(descEfectivo)} → a cobrar {formatPrecio(total - descEfectivo)}</span>
            </div>
            )}
            {error && <p className="text-red-500 text-xs">{error}</p>}
            <button onClick={confirmarPedido} disabled={guardando || !deliveryValido}
              className="w-full py-3 bg-neutral-800 hover:bg-neutral-700 text-white rounded-xl font-bold text-sm transition-colors disabled:opacity-50 flex items-center justify-center gap-2">
              {guardando ? <Loader2 className="h-4 w-4 animate-spin" /> : esDelivery ? 'Confirmar delivery' : 'Confirmar pedido'}
            </button>
            {esDelivery && !deliveryValido && <p className="text-neutral-400 text-xs text-center">Completá nombre, teléfono y dirección</p>}
          </div>
        )}
      </div>
    </div>
  )
}
