'use client'

import { avisar } from '@/components/admin/ConeDialog'
import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useEmpresa } from '@/lib/useEmpresa'
import { confirmarArqueoStock } from '@/lib/arqueo-confirmar'
import { traerRevisiones, sinRevision, ROTULO_REVISION, type MapaRevisiones } from '@/lib/pedidos/revisionAdmin'
import { ConePageHeader, ConeButton, ConeModal } from '@/components/admin/ConeComponents'
import { Loader2, TrendingUp, ShoppingBag, BarChart3, CreditCard, ChevronDown, ChevronRight, XCircle } from 'lucide-react'

interface Sucursal { id: string; nombre: string }
interface PedidoItem { nombre_producto_snap: string; nombre_presentacion_snap: string; precio_snap: number; cantidad: number; combo_ref?: string | null; pedido_item_opciones?: { nombre_snap: string; emoji_snap: string | null }[] }
interface PedidoVenta {
  id: string; numero_pedido: number; total: number; metodo_pago: string | null; estado: string
  created_at: string; fecha_pedido: string; sucursal_id: string; codigo_retiro: string; tipo_pedido?: string | null
  notas: string | null; motivo_cancelacion: string | null
  pedido_items: PedidoItem[]
}

function formatPrecio(n: number) { return `$${Number(n).toLocaleString('es-AR')}` }
function formatFecha(f: string) {
  const d = new Date(f + 'T00:00:00-03:00')
  return d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' })
}
function formatHora(ts: string) {
  return new Date(ts).toLocaleTimeString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit' })
}

const METODO_LABEL: Record<string, string> = { efectivo: 'Efectivo', transferencia: 'Transferencia', mp: 'Mercado Pago', debito: 'Debito', credito: 'Credito' } // 9c
// Canales de venta (misma regla que Caja): lo que no es delivery / take away / mesa / caja nace en el Kiosco.
const CANALES: { key: string; label: string }[] = [
  { key: 'kiosk', label: 'Kiosco' }, { key: 'delivery', label: 'Delivery' }, { key: 'takeaway', label: 'Take Away' },
  { key: 'mesa', label: 'Mesa' }, { key: 'caja', label: 'Caja (mostrador)' },
]
const canalDe = (t?: string | null) => (t === 'delivery' || t === 'takeaway' || t === 'mesa' || t === 'caja') ? t : 'kiosk'
const ESTADO_LABEL: Record<string, string> = { PENDING_PAYMENT: 'Pendiente', PAID: 'Pagado', PREPARING: 'Preparando', READY: 'Listo', DELIVERED: 'Entregado', CANCELLED: 'Cancelado' }
const ESTADO_BADGE: Record<string, string> = {
  PENDING_PAYMENT: 'bg-red-50 text-red-700', PAID: 'bg-blue-50 text-blue-700',
  PREPARING: 'bg-amber-50 text-amber-700', READY: 'bg-green-50 text-green-700',
  DELIVERED: 'bg-neutral-100 text-neutral-500', CANCELLED: 'bg-red-100 text-red-500'
}

const MOTIVOS_CANCELACION = [
  'Cliente desistió',
  'Error de pago',
  'Error de carga',
  'Producto no disponible',
  'Otro',
]

const RANGOS = [
  { key: 'hoy', label: 'Hoy' },
  { key: 'ayer', label: 'Ayer' },
  { key: '7dias', label: '7 días' },
  { key: '30dias', label: '30 días' },
  { key: 'custom', label: 'Personalizado' },
]

export default function VentasPage() {
  const { ctx } = useEmpresa()
  const [tab, setTab] = useState<'resumen' | 'historial' | 'arqueo'>('resumen')
  const [sucursales, setSucursales] = useState<Sucursal[]>([])
  const [pedidos, setPedidos] = useState<PedidoVenta[]>([])
  const [revisiones, setRevisiones] = useState<MapaRevisiones>({})   // marcas EN REVISIÓN / DUPLICADO (CTO 14/11)
  const [loading, setLoading] = useState(true)
  const [sucursalFiltro, setSucursalFiltro] = useState<string>('todas')
  const [metodoPagoFiltro, setMetodoPagoFiltro] = useState<string>('todos')
  const [estadoFiltro, setEstadoFiltro] = useState<string>('todos')
  const [rango, setRango] = useState<'hoy' | 'ayer' | '7dias' | '30dias' | 'custom'>('hoy')
  const [fechaDesde, setFechaDesde] = useState('')
  const [fechaHasta, setFechaHasta] = useState('')
  const [expandidos, setExpandidos] = useState<Set<string>>(new Set())
  const [modalCancelar, setModalCancelar] = useState(false)
  const [pedidoCancelar, setPedidoCancelar] = useState<PedidoVenta | null>(null)
  const [motivoCancelacion, setMotivoCancelacion] = useState('Cliente desistió')
  const [motivoCustom, setMotivoCustom] = useState('')
  const [cancelando, setCancelando] = useState(false)

  // Arqueo
  // MARINA-1: cierre formal sobre cierres_caja (5 métodos, declarado por método,
  // quién cierra, un cierre por día). La tabla arqueos vieja queda intacta (candidata E).
  interface Cierre { id: string; fecha: string; sucursal_id: string; totales_sistema: Record<string, number>; totales_declarados: Record<string, number>; diferencia: number; observaciones: string | null; cerrado_por: string | null; created_at: string }
  const METODOS_CIERRE = ['efectivo', 'transferencia', 'mp', 'debito', 'credito'] as const
  const [declarados, setDeclarados] = useState<Record<string, string>>({})
  const [cerradoPor, setCerradoPor] = useState('')
  const [arqueos, setArqueos] = useState<Cierre[]>([])
  const [loadingArqueo, setLoadingArqueo] = useState(false)
  const [efectivoContado, setEfectivoContado] = useState('')
  const [notasArqueo, setNotasArqueo] = useState('')
  const [guardandoArqueo, setGuardandoArqueo] = useState(false)
  const [arqueoGuardado, setArqueoGuardado] = useState(false)
  const [sucursalArqueo, setSucursalArqueo] = useState('')

  function getFechas() {
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
    const ayer = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
    const hace7 = new Date(Date.now() - 7 * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
    const hace30 = new Date(Date.now() - 30 * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
    if (rango === 'hoy') return { desde: hoy, hasta: hoy }
    if (rango === 'ayer') return { desde: ayer, hasta: ayer }
    if (rango === '7dias') return { desde: hace7, hasta: hoy }
    if (rango === '30dias') return { desde: hace30, hasta: hoy }
    return { desde: fechaDesde || hoy, hasta: fechaHasta || hoy }
  }

  async function cargar() {
    if (!ctx) return
    setLoading(true)
    const supabase = createClient()
    const { desde, hasta } = getFechas()

    const estados = tab === 'resumen'
      ? ['PAID', 'PREPARING', 'READY', 'DELIVERED']
      : estadoFiltro === 'todos'
        ? ['PENDING_PAYMENT', 'PAID', 'PREPARING', 'READY', 'DELIVERED', 'CANCELLED']
        : [estadoFiltro]

    // PostgREST corta en 1000 filas por request SIN avisar (los totales del mes salían
    // subestimados). Se trae por páginas hasta completar; orden estable (created_at, id).
    const POR_PAGINA = 1000
    const armarQuery = () => {
      let q = supabase
        .from('pedidos')
        .select(`id, numero_pedido, total, metodo_pago, estado, created_at, fecha_pedido, sucursal_id, codigo_retiro, tipo_pedido, notas, motivo_cancelacion,
        pedido_items(nombre_producto_snap, nombre_presentacion_snap, precio_snap, cantidad, combo_ref,
          pedido_item_opciones(nombre_snap, emoji_snap))`)
        .eq('empresa_id', ctx.empresaId)
        .in('estado', estados)
        .gte('fecha_pedido', desde)
        .lte('fecha_pedido', hasta)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
      if (sucursalFiltro !== 'todas') q = q.eq('sucursal_id', sucursalFiltro)
      if (metodoPagoFiltro !== 'todos') q = q.eq('metodo_pago', metodoPagoFiltro)
      return q
    }
    let todos: PedidoVenta[] = []
    for (let desdeFila = 0; ; desdeFila += POR_PAGINA) {
      const { data, error } = await armarQuery().range(desdeFila, desdeFila + POR_PAGINA - 1)
      if (error) { avisar(`Error cargando ventas: ${error.message}`); break }
      const pagina = (data ?? []) as PedidoVenta[]
      todos = todos.concat(pagina)
      if (pagina.length < POR_PAGINA) break
    }
    // Marcas de revisión de duplicados. Los EN REVISIÓN / DUPLICADO se MUESTRAN marcados en el listado y NO suman en el resumen de cobrados
    // (que ya trae solo PAID..DELIVERED: allí no deberían aparecer; se excluyen igual por seguridad). Sin poder verificar: se muestra lo de siempre.
    const mapa = await traerRevisiones(todos.map(p => p.id))
    setRevisiones(mapa ?? {})
    setPedidos(tab === 'resumen' ? sinRevision(todos, mapa) : todos)
    setLoading(false)
  }

  useEffect(() => {
    if (!ctx) return
    const supabase = createClient()
    supabase.from('sucursales').select('id, nombre').eq('empresa_id', ctx.empresaId).order('nombre')
      .then(({ data }) => setSucursales((data ?? []) as Sucursal[]))
  }, [ctx])

  useEffect(() => { cargar() }, [ctx, tab, rango, sucursalFiltro, metodoPagoFiltro, estadoFiltro, fechaDesde, fechaHasta])

  // MARINA-1: exportar EXACTAMENTE lo que la vista muestra (misma consulta,
  // mismos filtros — cero segunda fuente). CSV con ; y BOM para Excel AR.
  function exportarCSV() {
    const cols = ['fecha_pedido', 'numero_pedido', 'tipo_pedido', 'origen', 'estado', 'metodo_pago', 'total']
    const nombreSuc = (id: string | null | undefined) => sucursales.find(s => s.id === id)?.nombre ?? ''
    const filas = pedidos.map(p => {
      const r = p as unknown as Record<string, unknown>
      return [...cols.map(c => String(r[c] ?? '')), nombreSuc(r['sucursal_id'] as string)].map(v => '"' + v.replace(/"/g, '""') + '"').join(';')
    })
    const csv = '\ufeff' + [...cols, 'sucursal'].join(';') + '\n' + filas.join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url; a.download = `ventas_${new Date().toLocaleDateString('en-CA')}.csv`; a.click()
    URL.revokeObjectURL(url)
  }

  // ══ 9b — pendientes de arqueo + confirmación (DELTA por ajustar_stock) ══
  interface ArqItem { id: string; producto_id: string; presentacion_id?: string | null; teorico: number; fisico: number; diferencia: number; descartado: boolean }
  interface ArqueoStock { id: string; sucursal_id: string; alcance: string; contado_por: string | null; observaciones: string | null; created_at: string; estado: string; confirmado_por: string | null; arqueo_items: ArqItem[] }
  const [arqueosStock, setArqueosStock] = useState<ArqueoStock[]>([])
  const [prodNombres, setProdNombres] = useState<Record<string, string>>({})
  const [presNombres, setPresNombres] = useState<Record<string, string>>({})
  const [confirmadoPor, setConfirmadoPor] = useState('')
  const [confirmando, setConfirmando] = useState<string | null>(null)
  async function cargarArqueosStock() {
    if (!ctx) return
    const sb = createClient()
    const { data } = await sb.from('arqueos_stock').select('*, arqueo_items(*)')
      .eq('empresa_id', ctx.empresaId).order('created_at', { ascending: false }).limit(30)
    const arr = (data ?? []) as ArqueoStock[]
    setArqueosStock(arr)
    const ids = [...new Set(arr.flatMap(a => a.arqueo_items.map(i => i.producto_id)))]
    if (ids.length) {
      const { data: prods } = await sb.from('productos').select('id, nombre').in('id', ids)
      setProdNombres(Object.fromEntries((prods ?? []).map((p: { id: string; nombre: string }) => [p.id, p.nombre])))
    }
    const presIds = [...new Set(arr.flatMap(a => a.arqueo_items.map(i => i.presentacion_id).filter((x): x is string => !!x)))]
    if (presIds.length) {
      const { data: pr } = await sb.from('presentaciones').select('id, nombre').in('id', presIds)
      setPresNombres(Object.fromEntries((pr ?? []).map((p: { id: string; nombre: string }) => [p.id, p.nombre])))
    }
  }
  async function toggleDescartar(item: ArqItem) {
    await createClient().from('arqueo_items').update({ descartado: !item.descartado }).eq('id', item.id)
    cargarArqueosStock()
  }
  async function confirmarArqueo(a: ArqueoStock) {
    if (!ctx) return
    setConfirmando(a.id)
    // R1 (21/10): la lógica vive en lib/arqueo-confirmar — relee el estado, salta los
    // ítems ya ajustados y no marca un ítem si su ajuste falló. Mismo DELTA por ajustar_stock.
    const r = await confirmarArqueoStock(createClient(), {
      empresaId: ctx.empresaId, arqueoId: a.id, confirmadoPor: confirmadoPor || 'admin',
      nombreProducto: id => prodNombres[id] ?? id, formatFecha,
    })
    if (!r.ok) avisar(r.error)
    setConfirmando(null)
    if (r.ok) setConfirmadoPor('')
    cargarArqueosStock()
  }

  async function cargarArqueos() {
    cargarArqueosStock()  // 9b: los arqueos viajan con la misma carga del tab
    if (!ctx) return
    setLoadingArqueo(true)
    const supabase = createClient()
    const { data } = await supabase
      .from('cierres_caja')
      .select('*')
      .eq('empresa_id', ctx.empresaId)
      .order('created_at', { ascending: false })
      .limit(20)
    setArqueos((data ?? []) as Cierre[])
    setLoadingArqueo(false)
  }

  async function registrarArqueo() {
    if (!ctx) return
    setGuardandoArqueo(true)
    const supabase = createClient()
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
    const sucId = sucursalArqueo || (sucursales[0]?.id ?? null)
    let query = supabase.from('pedidos').select('total, metodo_pago')
      .eq('empresa_id', ctx.empresaId).eq('fecha_pedido', hoy)
      .in('estado', ['PAID', 'PREPARING', 'READY', 'DELIVERED'])
    if (sucId) query = query.eq('sucursal_id', sucId)
    const { data: pedidosHoy } = await query
    const sistema: Record<string, number> = {}
    for (const met of METODOS_CIERRE) sistema[met] = (pedidosHoy ?? []).filter((p: { metodo_pago: string | null }) => p.metodo_pago === met).reduce((a: number, p: { total: number }) => a + Number(p.total), 0)
    const decl: Record<string, number> = {}
    let diferencia = 0
    for (const met of METODOS_CIERRE) {
      if (declarados[met] !== undefined && declarados[met] !== '') {
        decl[met] = parseFloat(declarados[met]) || 0
        diferencia += decl[met] - sistema[met]
      }
    }
    const { error } = await supabase.from('cierres_caja').insert({
      empresa_id: ctx.empresaId, sucursal_id: sucId, fecha: hoy,
      totales_sistema: sistema, totales_declarados: decl,
      diferencia, observaciones: notasArqueo || null, cerrado_por: cerradoPor || null,
    })
    setGuardandoArqueo(false)
    if (error) { avisar(error.code === '23505' ? 'La caja de hoy ya fue cerrada para esta sucursal (un cierre por día).' : 'No se pudo guardar: ' + error.message); return }
    setArqueoGuardado(true); setDeclarados({}); setNotasArqueo(''); setCerradoPor('')
    setTimeout(() => setArqueoGuardado(false), 3000)
    cargarArqueos()
  }

  async function cancelarPedido() {
    if (!pedidoCancelar) return
    setCancelando(true)
    const supabase = createClient()
    const motivo = motivoCancelacion === 'Otro' ? motivoCustom : motivoCancelacion
    await supabase.from('pedidos').update({ estado: 'CANCELLED', motivo_cancelacion: motivo }).eq('id', pedidoCancelar.id)
    setCancelando(false)
    setModalCancelar(false)
    setPedidoCancelar(null)
    cargar()
  }

  function toggleExpandido(id: string) {
    setExpandidos(prev => { const s = new Set(prev); s.has(id) ? s.delete(id) : s.add(id); return s })
  }

  // Stats para resumen
  const pedidosResumen = pedidos.filter(p => p.estado !== 'CANCELLED')
  const totalFacturacion = pedidosResumen.reduce((acc, p) => acc + Number(p.total), 0)
  const ticketPromedio = pedidosResumen.length > 0 ? Math.round(totalFacturacion / pedidosResumen.length) : 0
  const porCanal: Record<string, number> = {}
  pedidosResumen.forEach(p => { const c = canalDe(p.tipo_pedido); porCanal[c] = (porCanal[c] ?? 0) + 1 })
  // Helado por kilo: desglosar por presentación; gramos por presentación para el ranking de sabores
  const GRAMOS: Record<string, number> = { '1 Kg': 1000, '1/2 Kg': 500, '1/4 Kg': 250 }
  // Los componentes de una promo guardan la presentación con el nombre del slot adelante
  // ("Limón: Helado de Limón 1 Kg", "Pote 1: Helado artesanal 1/4 Kg"): el peso se lee del final.
  const gramosDe = (pres: string): number => {
    if (GRAMOS[pres] != null) return GRAMOS[pres]
    const m = /(1\/2|1\/4|1) Kg$/i.exec((pres ?? '').trim())
    return m ? GRAMOS[`${m[1]} Kg`] ?? 0 : 0
  }
  const porProducto: Record<string, { nombre: string; cantidad: number; total: number; promos: Set<string>; sabores: Record<string, { nombre: string; emoji: string | null; gramos: number; veces: number }> }> = {}
  const porSabor: Record<string, { nombre: string; emoji: string | null; gramos: number; veces: number }> = {}
  pedidosResumen.forEach(p => {
    p.pedido_items?.forEach(item => {
      const esHeladoKilo = GRAMOS[item.nombre_presentacion_snap] != null
      const key = esHeladoKilo ? `${item.nombre_producto_snap} ${item.nombre_presentacion_snap}` : item.nombre_producto_snap
      if (!porProducto[key]) porProducto[key] = { nombre: key, cantidad: 0, total: 0, promos: new Set<string>(), sabores: {} }
      porProducto[key].cantidad += item.cantidad
      porProducto[key].total += Number(item.precio_snap) * item.cantidad
      // Una promo se guarda como UN ítem por componente (cantidad 1, mismo combo_ref): "unidades" cuenta componentes; las promos vendidas se cuentan por combo_ref distinto.
      if (item.combo_ref) porProducto[key].promos.add(`${p.id}|${item.combo_ref}`)
      // Sabores: helado por kilo reparte gramos entre sabores; baldes/tortas cuentan por variedad elegida
      const ops = item.pedido_item_opciones ?? []
      if (ops.length > 0) {
        const gPorSabor = (gramosDe(item.nombre_presentacion_snap) / ops.length) * item.cantidad
        ops.forEach(op => {
          const sk = op.nombre_snap
          if (!porSabor[sk]) porSabor[sk] = { nombre: sk, emoji: op.emoji_snap, gramos: 0, veces: 0 }
          porSabor[sk].gramos += gPorSabor
          porSabor[sk].veces += item.cantidad
          if (!porProducto[key].sabores[sk]) porProducto[key].sabores[sk] = { nombre: sk, emoji: op.emoji_snap, gramos: 0, veces: 0 }
          porProducto[key].sabores[sk].gramos += gPorSabor
          porProducto[key].sabores[sk].veces += item.cantidad
        })
      }
    })
  })
  const rankingProductos = Object.values(porProducto).sort((a, b) => b.total - a.total).slice(0, 8)
  const rankingSabores = Object.values(porSabor).sort((a, b) => b.gramos - a.gramos || b.veces - a.veces).slice(0, 12)
  const [prodExpandido, setProdExpandido] = useState<string | null>(null)
  const porMetodo: Record<string, number> = {}
  pedidosResumen.forEach(p => { const m = p.metodo_pago ?? 'otro'; porMetodo[m] = (porMetodo[m] ?? 0) + Number(p.total) })

  const Filtros = () => (
    <div className="bg-white rounded-2xl border border-neutral-100 p-4 mb-6 shadow-sm">
      <div className="flex flex-wrap gap-3 items-end">
        <div className="space-y-1.5">
          <p className="text-xs font-semibold text-neutral-400 uppercase tracking-wide">Período</p>
          <div className="flex gap-1.5 flex-wrap">
            {RANGOS.map(r => (
              <button key={r.key} onClick={() => setRango(r.key as typeof rango)}
                className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-colors ${rango === r.key ? 'bg-neutral-800 text-white' : 'bg-neutral-100 text-neutral-500 hover:bg-neutral-200'}`}>
                {r.label}
              </button>
            ))}
          </div>
        </div>
        {rango === 'custom' && (
          <div className="flex items-end gap-2">
            <div className="space-y-1.5">
              <p className="text-xs font-semibold text-neutral-400">Desde</p>
              <input type="date" value={fechaDesde} onChange={e => setFechaDesde(e.target.value)}
                className="px-3 py-1.5 rounded-xl border border-neutral-200 text-xs focus:outline-none focus:border-neutral-400" />
            </div>
            <div className="space-y-1.5">
              <p className="text-xs font-semibold text-neutral-400">Hasta</p>
              <input type="date" value={fechaHasta} onChange={e => setFechaHasta(e.target.value)}
                className="px-3 py-1.5 rounded-xl border border-neutral-200 text-xs focus:outline-none focus:border-neutral-400" />
            </div>
          </div>
        )}
        {sucursales.length > 1 && (
          <div className="space-y-1.5">
            <p className="text-xs font-semibold text-neutral-400 uppercase tracking-wide">Sucursal</p>
            <select value={sucursalFiltro} onChange={e => setSucursalFiltro(e.target.value)}
              className="px-3 py-1.5 rounded-xl border border-neutral-200 text-xs focus:outline-none focus:border-neutral-400 bg-white">
              <option value="todas">Todas</option>
              {sucursales.map(s => <option key={s.id} value={s.id}>{s.nombre}</option>)}
            </select>
          </div>
        )}
        <div className="space-y-1.5">
          <p className="text-xs font-semibold text-neutral-400 uppercase tracking-wide">Método</p>
          <select value={metodoPagoFiltro} onChange={e => setMetodoPagoFiltro(e.target.value)}
            className="px-3 py-1.5 rounded-xl border border-neutral-200 text-xs focus:outline-none focus:border-neutral-400 bg-white">
            <option value="todos">Todos</option>
            <option value="efectivo">Efectivo</option>
            <option value="transferencia">Transferencia</option>
            <option value="mp">Mercado Pago</option>
            <option value="debito">Debito</option>
              <option value="credito">Credito</option>
            </select>
        </div>
        {tab === 'historial' && (
          <div className="space-y-1.5">
            <p className="text-xs font-semibold text-neutral-400 uppercase tracking-wide">Estado</p>
            <select value={estadoFiltro} onChange={e => setEstadoFiltro(e.target.value)}
              className="px-3 py-1.5 rounded-xl border border-neutral-200 text-xs focus:outline-none focus:border-neutral-400 bg-white">
              <option value="todos">Todos</option>
              <option value="DELIVERED">Entregados</option>
              <option value="CANCELLED">Cancelados</option>
              <option value="PENDING_PAYMENT">Pendientes</option>
            </select>
          </div>
        )}
      </div>
    </div>
  )

  return (
    <div>
      <ConePageHeader title="Ventas" description="Reportes, historial y gestión de pedidos" />

      {/* Tabs */}
      <div className="flex gap-1 bg-neutral-100 p-1 rounded-xl mb-6 w-fit">
        <button onClick={() => setTab('resumen')}
          className={`px-5 py-2 rounded-lg text-sm font-semibold transition-all ${tab === 'resumen' ? 'bg-white text-neutral-900 shadow-sm' : 'text-neutral-400 hover:text-neutral-600'}`}>
          Resumen
        </button>
        <button onClick={() => setTab('historial')}
          className={`px-5 py-2 rounded-lg text-sm font-semibold transition-all ${tab === 'historial' ? 'bg-white text-neutral-900 shadow-sm' : 'text-neutral-400 hover:text-neutral-600'}`}>
          Historial
        </button>
        <button onClick={() => { setTab('arqueo'); cargarArqueos() }}
          className={`px-5 py-2 rounded-lg text-sm font-semibold transition-all ${tab === 'arqueo' ? 'bg-white text-neutral-900 shadow-sm' : 'text-neutral-400 hover:text-neutral-600'}`}>
          Arqueo
        </button>
        <button onClick={exportarCSV} disabled={pedidos.length === 0}
          title="Exporta lo que está en pantalla, con los filtros aplicados"
          className="ml-auto px-4 py-2 rounded-lg text-sm font-semibold bg-neutral-800 text-white hover:bg-neutral-700 disabled:opacity-40 transition-colors">📥 Exportar CSV</button>
      </div>

      <Filtros />

      {loading ? (
        <div className="flex justify-center py-20"><Loader2 className="h-6 w-6 animate-spin text-neutral-300" /></div>
      ) : tab === 'resumen' ? (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
            <div className="bg-white rounded-2xl border border-neutral-100 p-5 shadow-sm">
              <div className="flex items-center justify-between mb-3">
                <p className="text-neutral-400 text-sm font-medium">Facturación</p>
                <div className="w-8 h-8 bg-green-50 rounded-xl flex items-center justify-center"><TrendingUp className="h-4 w-4 text-green-600" /></div>
              </div>
              <p className="text-2xl font-black text-neutral-800">{formatPrecio(totalFacturacion)}</p>
            </div>
            <div className="bg-white rounded-2xl border border-neutral-100 p-5 shadow-sm">
              <div className="flex items-center justify-between mb-3">
                <p className="text-neutral-400 text-sm font-medium">Pedidos</p>
                <div className="w-8 h-8 bg-blue-50 rounded-xl flex items-center justify-center"><ShoppingBag className="h-4 w-4 text-blue-600" /></div>
              </div>
              <p className="text-2xl font-black text-neutral-800">{pedidosResumen.length}</p>
              {pedidosResumen.length > 0 && (
                <div className="space-y-1 mt-3">
                  {CANALES.filter(c => porCanal[c.key]).map(c => (
                    <div key={c.key} className="flex justify-between items-center">
                      <span className="text-neutral-500 text-xs">{c.label}</span>
                      <span className="text-neutral-700 text-xs font-bold">{porCanal[c.key]}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="bg-white rounded-2xl border border-neutral-100 p-5 shadow-sm">
              <div className="flex items-center justify-between mb-3">
                <p className="text-neutral-400 text-sm font-medium">Ticket promedio</p>
                <div className="w-8 h-8 bg-amber-50 rounded-xl flex items-center justify-center"><BarChart3 className="h-4 w-4 text-amber-600" /></div>
              </div>
              <p className="text-2xl font-black text-neutral-800">{formatPrecio(ticketPromedio)}</p>
            </div>
            <div className="bg-white rounded-2xl border border-neutral-100 p-5 shadow-sm">
              <div className="flex items-center justify-between mb-3">
                <p className="text-neutral-400 text-sm font-medium">Métodos de pago</p>
                <div className="w-8 h-8 bg-purple-50 rounded-xl flex items-center justify-center"><CreditCard className="h-4 w-4 text-purple-600" /></div>
              </div>
              <div className="space-y-1">
                {Object.entries(porMetodo).map(([m, v]) => (
                  <div key={m} className="flex justify-between items-center">
                    <span className="text-neutral-500 text-xs">{METODO_LABEL[m] ?? m}</span>
                    <span className="text-neutral-700 text-xs font-bold">{formatPrecio(v)}</span>
                  </div>
                ))}
                {Object.keys(porMetodo).length === 0 && <p className="text-neutral-300 text-xs">Sin datos</p>}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-neutral-50"><h3 className="font-bold text-neutral-700">Productos más vendidos</h3></div>
              {rankingProductos.length === 0 ? (
                <div className="px-5 py-10 text-center text-neutral-300 text-sm">Sin datos</div>
              ) : (
                <div className="divide-y divide-neutral-50">
                  {rankingProductos.map((p, i) => {
                    const sabs = Object.values(p.sabores).sort((a, b) => b.gramos - a.gramos || b.veces - a.veces).slice(0, 8)
                    const abierto = prodExpandido === p.nombre
                    return (
                      <div key={p.nombre}>
                        <button onClick={() => setProdExpandido(abierto ? null : p.nombre)}
                          className="w-full flex items-center justify-between px-5 py-3 text-left hover:bg-neutral-50 transition-colors">
                          <div className="flex items-center gap-3">
                            <span className="text-neutral-300 text-xs font-bold w-4">{i + 1}</span>
                            <span className="text-neutral-700 text-sm font-medium">{p.nombre}</span>
                            {sabs.length > 0 && <span className="text-neutral-300 text-xs">{abierto ? '▲' : '▼'}</span>}
                          </div>
                          <div className="text-right">
                            <p className="text-neutral-800 text-sm font-bold">{formatPrecio(p.total)}</p>
                            <p className="text-neutral-400 text-xs">{p.promos.size > 0 ? `${p.promos.size} ${p.promos.size === 1 ? 'promo' : 'promos'} · ` : ''}{p.cantidad} unidades</p>
                          </div>
                        </button>
                        {abierto && sabs.length > 0 && (
                          <div className="bg-neutral-50 px-5 py-2 space-y-1">
                            {sabs.map(sb => (
                              <div key={sb.nombre} className="flex items-center justify-between text-xs py-1">
                                <span className="text-neutral-600">{sb.emoji ?? ''} {sb.nombre}</span>
                                <span className="text-neutral-500 font-semibold">{sb.gramos > 0 ? (sb.gramos >= 1000 ? `${(sb.gramos / 1000).toFixed(1)} kg` : `${Math.round(sb.gramos)} g`) : `${sb.veces} veces`}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
              <div className="px-5 py-4 border-y border-neutral-50 mt-2"><h3 className="font-bold text-neutral-700">Opciones más pedidas</h3><p className="text-xs text-neutral-400">Presentaciones por peso en gramos estimados · resto por veces elegido</p></div>
              {rankingSabores.length === 0 ? (
                <div className="px-5 py-6 text-center text-neutral-300 text-sm">Sin datos</div>
              ) : (
                <div className="divide-y divide-neutral-50">
                  {rankingSabores.map((sb, i) => (
                    <div key={sb.nombre} className="flex items-center justify-between px-5 py-2.5">
                      <div className="flex items-center gap-3">
                        <span className="text-neutral-300 text-xs font-bold w-4">{i + 1}</span>
                        <span className="text-neutral-700 text-sm font-medium">{sb.emoji ?? ''} {sb.nombre}</span>
                      </div>
                      <div className="text-right">
                        {sb.gramos > 0 && <p className="text-neutral-800 text-sm font-bold">{sb.gramos >= 1000 ? `${(sb.gramos / 1000).toFixed(1)} kg` : `${Math.round(sb.gramos)} g`}</p>}
                        <p className="text-neutral-400 text-xs">{sb.veces} veces</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-neutral-50"><h3 className="font-bold text-neutral-700">Últimos pedidos</h3></div>
              {pedidosResumen.length === 0 ? (
                <div className="px-5 py-10 text-center text-neutral-300 text-sm">Sin pedidos en el período</div>
              ) : (
                <div className="divide-y divide-neutral-50 max-h-80 overflow-y-auto">
                  {pedidosResumen.slice(0, 20).map(p => (
                    <div key={p.id} className="flex items-center justify-between px-5 py-3">
                      <div>
                        <p className="text-neutral-800 text-sm font-bold">#{p.numero_pedido}</p>
                        <p className="text-neutral-400 text-xs">{formatFecha(p.fecha_pedido)} {formatHora(p.created_at)} · {METODO_LABEL[p.metodo_pago ?? ''] ?? '—'}</p>
                      </div>
                      <p className="text-neutral-700 font-bold text-sm">{formatPrecio(Number(p.total))}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      ) : (
        /* Historial */
        <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm overflow-hidden">
          <div className="px-5 py-4 border-b border-neutral-50 flex items-center justify-between">
            <h3 className="font-bold text-neutral-700">{pedidos.length} pedido{pedidos.length !== 1 ? 's' : ''}</h3>
          </div>
          {pedidos.length === 0 ? (
            <div className="px-5 py-16 text-center text-neutral-300 text-sm">Sin pedidos en el período seleccionado</div>
          ) : (
            <div className="divide-y divide-neutral-50">
              {pedidos.map(p => {
                const expandido = expandidos.has(p.id)
                const cancelable = ['PENDING_PAYMENT', 'PAID', 'PREPARING'].includes(p.estado)
                return (
                  <div key={p.id}>
                    <div className="flex items-center gap-3 px-5 py-3 hover:bg-neutral-50/50 transition-colors cursor-pointer"
                      onClick={() => toggleExpandido(p.id)}>
                      <button className="text-neutral-300">
                        {expandido ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                      </button>
                      <div className="flex-1 grid grid-cols-5 gap-3 items-center">
                        <div>
                          <p className="text-neutral-800 font-bold text-sm">#{p.numero_pedido}</p>
                          {revisiones[p.id] && <span data-testid="marca-revision" className={`inline-block text-[10px] font-extrabold px-1.5 py-0.5 rounded text-white ${revisiones[p.id] === 'DUPLICADO' ? 'bg-red-600' : 'bg-amber-500'}`}>{ROTULO_REVISION[revisiones[p.id]]}</span>}
                          <p className="text-neutral-400 text-xs">{formatHora(p.created_at)}</p>
                        </div>
                        <div>
                          <p className="text-neutral-600 text-xs truncate">{p.pedido_items.map(i => i.nombre_producto_snap).join(', ')}</p>
                        </div>
                        <div>
                          <span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${ESTADO_BADGE[p.estado]}`}>{ESTADO_LABEL[p.estado]}</span>
                        </div>
                        <div>
                          <p className="text-neutral-500 text-xs">{METODO_LABEL[p.metodo_pago ?? ''] ?? '—'}</p>
                        </div>
                        <div className="flex items-center justify-between">
                          <p className="text-neutral-800 font-bold text-sm">{formatPrecio(Number(p.total))}</p>
                          {cancelable && (
                            <button onClick={e => { e.stopPropagation(); setPedidoCancelar(p); setModalCancelar(true) }}
                              className="p-1.5 text-neutral-300 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors">
                              <XCircle className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                    {expandido && (
                      <div className="px-14 pb-4 bg-neutral-50/50">
                        <div className="bg-white rounded-xl border border-neutral-100 overflow-hidden">
                          {p.pedido_items.map((item, i) => (
                            <div key={i} className={`px-4 py-3 ${i < p.pedido_items.length - 1 ? 'border-b border-neutral-50' : ''}`}>
                              <div className="flex justify-between items-start">
                                <div>
                                  <p className="text-neutral-700 text-sm font-semibold">{item.nombre_producto_snap}</p>
                                  <p className="text-neutral-400 text-xs">{item.nombre_presentacion_snap}</p>
                                  {item.pedido_item_opciones && item.pedido_item_opciones.length > 0 && (
                                    <p className="text-neutral-400 text-xs mt-0.5">
                                      {item.pedido_item_opciones.map(op => `${op.emoji_snap ?? ''} ${op.nombre_snap}`).join(' · ')}
                                    </p>
                                  )}
                                </div>
                                <p className="text-neutral-700 text-sm font-bold">{formatPrecio(item.precio_snap)}</p>
                              </div>
                            </div>
                          ))}
                        </div>
                        {p.notas && <p className="text-amber-600 text-xs mt-2">📝 {p.notas}</p>}
                        {p.motivo_cancelacion && <p className="text-red-500 text-xs mt-2">❌ Cancelado: {p.motivo_cancelacion}</p>}
                        <p className="text-neutral-400 text-xs mt-2">Código: {p.codigo_retiro} · {formatFecha(p.fecha_pedido)}</p>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'arqueo' && (
        <div className="space-y-6">
          {/* Selector sucursal */}
          {sucursales.length > 1 && (
            <div className="flex items-center gap-3">
              <p className="text-sm font-semibold text-neutral-700">Sucursal:</p>
              <div className="flex gap-2">
                {sucursales.map(s => (
                  <button key={s.id} onClick={() => setSucursalArqueo(s.id)}
                    className={`px-4 py-2 rounded-xl text-sm font-semibold transition-colors ${sucursalArqueo === s.id ? 'bg-neutral-800 text-white' : 'bg-neutral-100 text-neutral-500 hover:bg-neutral-200'}`}>
                    {s.nombre}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* MARINA-1 (regla JC): el cierre se EJECUTA desde CAJA al fin del turno,
              firmado por el operador de la sesión. El admin CONSULTA acá. */}
          <div className="bg-blue-50 border border-blue-100 rounded-2xl px-5 py-4">
            <p className="text-sm font-semibold text-blue-800">🔒 El cierre de caja se realiza desde la pantalla de Caja, al fin de cada turno.</p>
            <p className="text-xs text-blue-600 mt-0.5">Cada cierre queda firmado por el operador de la sesión. Acá ves el historial de todas las sucursales.</p>
          </div>

          {/* 9b — Arqueos de stock: pendientes + historial */}
          {arqueosStock.length > 0 && (
            <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-neutral-50"><h3 className="font-bold text-neutral-700">📦 Arqueos de stock</h3></div>
              <div className="divide-y divide-neutral-50">
                {arqueosStock.map(a => (
                  <div key={a.id} className="px-5 py-4">
                    <div className="flex items-center justify-between mb-2">
                      <div>
                        <p className="text-sm font-bold text-neutral-700">
                          {formatFecha(a.created_at.slice(0, 10))} {new Date(a.created_at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Argentina/Buenos_Aires' })}
                          <span className="text-xs text-neutral-400 font-medium"> · 🏪 {sucursales.find(s => s.id === a.sucursal_id)?.nombre ?? ''} · {a.alcance} · 👤 {a.contado_por ?? '—'}</span>
                        </p>
                        {a.observaciones && <p className="text-xs text-neutral-400">📝 {a.observaciones}</p>}
                      </div>
                      <span className={`text-xs font-bold px-2.5 py-1 rounded-full ${a.estado === 'pendiente' ? 'bg-amber-50 text-amber-700' : 'bg-green-50 text-green-700'}`}>
                        {a.estado === 'pendiente' ? '⏳ PENDIENTE' : `✓ Confirmado por ${a.confirmado_por}`}
                      </span>
                    </div>
                    <div className="space-y-1">
                      {a.arqueo_items.map(it => (
                        <div key={it.id} className={`flex items-center gap-3 text-sm ${it.descartado ? 'opacity-40 line-through' : ''}`}>
                          <span className="flex-1 truncate text-neutral-600">{(prodNombres[it.producto_id] ?? '…') + (it.presentacion_id ? ' · ' + (presNombres[it.presentacion_id] ?? '…') : '')}</span>
                          <span className="text-xs text-neutral-400 w-24 text-right">sist. {it.teorico}</span>
                          <span className="text-xs font-bold text-neutral-700 w-20 text-right">físico {it.fisico}</span>
                          <span className={`text-xs font-black w-14 text-right ${Number(it.diferencia) === 0 ? 'text-green-600' : 'text-red-500'}`}>{Number(it.diferencia) > 0 ? '+' : ''}{it.diferencia}</span>
                          {a.estado === 'pendiente' && (
                            <button onClick={() => toggleDescartar(it)} title={it.descartado ? 'Incluir de nuevo' : 'Descartar (recontar después)'}
                              className="text-xs text-neutral-300 hover:text-red-500">✕</button>
                          )}
                        </div>
                      ))}
                    </div>
                    {a.estado === 'pendiente' && (
                      <div className="flex items-center gap-2 mt-3 pt-3 border-t border-neutral-50">
                        <input value={confirmando === a.id ? '' : confirmadoPor} onChange={e => setConfirmadoPor(e.target.value)} placeholder="👤 Confirmado por"
                          className="flex-1 px-3 py-2 rounded-xl border border-neutral-200 text-sm focus:outline-none" />
                        <button onClick={() => confirmarArqueo(a)} disabled={confirmando === a.id}
                          className="px-4 py-2 rounded-xl bg-neutral-800 text-white text-sm font-bold disabled:opacity-40">
                          {confirmando === a.id ? 'Ajustando…' : '✓ Confirmar y ajustar'}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Historial de cierres */}
          {arqueos.length > 0 && (
            <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-neutral-50"><h3 className="font-bold text-neutral-700">Cierres anteriores</h3></div>
              <div className="divide-y divide-neutral-50">
                {arqueos.map(a => {
                  const totalSist = Object.values(a.totales_sistema ?? {}).reduce((x, y) => x + Number(y), 0)
                  return (
                    <div key={a.id} className="px-5 py-3 flex items-center justify-between">
                      <div>
                        <p className="text-sm font-bold text-neutral-700">{formatFecha(a.fecha)} {new Date(a.created_at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Argentina/Buenos_Aires' })} <span className="text-xs text-neutral-400 font-medium">· 🏪 {sucursales.find(s => s.id === a.sucursal_id)?.nombre ?? a.sucursal_id.slice(0, 8)}</span>{a.cerrado_por ? <span className="text-xs text-neutral-400 font-medium"> · 👤 {a.cerrado_por}</span> : null}</p>
                        <p className="text-xs text-neutral-400">{METODOS_CIERRE.filter(mtd => Number(a.totales_sistema?.[mtd] ?? 0) > 0).map(mtd => `${mtd}: ${formatPrecio(Number(a.totales_sistema[mtd]))}`).join(' · ')}</p>
                        {a.observaciones && <p className="text-xs text-neutral-400 mt-0.5">📝 {a.observaciones}</p>}
                      </div>
                      <div className="text-right">
                        <p className="text-sm font-black text-neutral-800">{formatPrecio(totalSist)}</p>
                        <p className={`text-xs font-semibold ${Number(a.diferencia) === 0 ? 'text-green-600' : Number(a.diferencia) > 0 ? 'text-blue-600' : 'text-red-500'}`}>{Number(a.diferencia) >= 0 ? '+' : ''}{formatPrecio(Number(a.diferencia))}</p>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Modal cancelar */}
      <ConeModal open={modalCancelar} onClose={() => setModalCancelar(false)} title="Cancelar pedido"
        footer={<>
          <ConeButton variant="outline" onClick={() => setModalCancelar(false)}>Volver</ConeButton>
          <ConeButton onClick={cancelarPedido} loading={cancelando}>
            <span className="text-red-500">Confirmar cancelación</span>
          </ConeButton>
        </>}>
        {pedidoCancelar && (
          <div className="space-y-4">
            <div className="bg-red-50 border border-red-100 rounded-xl px-4 py-3">
              <p className="text-red-700 text-sm font-semibold">Pedido #{pedidoCancelar.numero_pedido} — {formatPrecio(pedidoCancelar.total)}</p>
              <p className="text-red-500 text-xs mt-0.5">Esta acción no se puede deshacer</p>
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-semibold text-neutral-700">Motivo de cancelación</p>
              <div className="space-y-2">
                {MOTIVOS_CANCELACION.map(m => (
                  <label key={m} className="flex items-center gap-2 cursor-pointer">
                    <input type="radio" name="motivo" value={m} checked={motivoCancelacion === m}
                      onChange={() => setMotivoCancelacion(m)} className="w-4 h-4" />
                    <span className="text-sm text-neutral-700">{m}</span>
                  </label>
                ))}
              </div>
              {motivoCancelacion === 'Otro' && (
                <input value={motivoCustom} onChange={e => setMotivoCustom(e.target.value)}
                  placeholder="Describí el motivo..."
                  className="w-full mt-2 px-3 py-2 rounded-xl border border-neutral-200 text-sm focus:outline-none focus:border-neutral-400" />
              )}
            </div>
          </div>
        )}
      </ConeModal>
    </div>
  )
}
