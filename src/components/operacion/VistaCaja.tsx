'use client'

import { agruparComponentes, lineasResumen, unificarSueltos } from '@/lib/agruparComponentes'
import { useEffect, useState, useCallback, useRef } from 'react'
import { avisar, confirmar } from '@/components/admin/ConeDialog'
import { createClient } from '@/lib/supabase/client'
import { Plus, ShoppingBag, Loader2, RefreshCw, CheckCircle, Bike, Printer, History, ChevronLeft, ChevronRight, CloudRain, Trash2, Volume2, VolumeX } from 'lucide-react'
import NuevoPedido from './NuevoPedido'
import RevisionDuplicado, { BadgeRevision } from './RevisionDuplicado'
import type { RevisionVista } from '@/lib/pedidos/revision'
import { normalizarTipoCaptura, TEXTO_PDF_ARCHIVADO } from '@/lib/comprobante-caja'

interface Dispositivo { id: string; empresa_id: string; sucursal_id: string }
interface SesionOperador { session_id: string; operador: { id: string; nombre: string; puede_cobrar: boolean; puede_preparar: boolean; sucursal_id: string | null } }
interface OpcionItem { nombre_snap: string; emoji_snap: string | null }
interface PedidoItem { id: string; nombre_producto_snap: string; nombre_presentacion_snap: string; precio_snap: number; cantidad: number; combo_ref?: string | null; promo_nombre_snap?: string | null; pedido_item_opciones: OpcionItem[] }
interface DatosDelivery { nombre: string; telefono: string; direccion: string; entre_calles?: string }
interface Colaborador { id: string; nombre: string; emoji_reparto?: string | null }
interface Pedido { id: string; numero_pedido: number; codigo_retiro: string; estado: string; total: number; descuento_cobro?: number | null; descuento_cobro_detalle?: string | null; metodo_pago: string | null; notas: string | null; created_at: string; numero_mesa?: number | null; pagado?: boolean; nombre_cliente?: string | null; mesa_cuenta_id?: string | null; pedido_pagos?: { metodo: string; monto: number }[]; sucursales?: { nombre: string }; pedido_items: PedidoItem[]; tipo_pedido?: string | null; costo_envio?: number; datos_delivery?: DatosDelivery | null; tiene_captura?: boolean; colaborador_id?: string | null; colaborador_nombre?: string | null; hora_retiro?: string | null; comanda_impresa_at?: string | null; ticket_impreso_at?: string | null; updated_at?: string; facturas?: { estado: string }[]; cuenta_transfer?: { nombre: string } | null; cuenta_mp?: { nombre: string } | null; /* POSIBLE DUPLICADO (CTO 14/11): presente solo si el pedido está en revisión (PENDIENTE) o fue marcado DUPLICADO */ revision?: RevisionVista | null }

const ESTADO_LABEL: Record<string, string> = { PENDING_PAYMENT: 'Pendiente', PAID: 'Pagado', PREPARING: 'Preparando', READY: 'Listo', DELIVERED: 'Entregado' }
const ESTADO_DOT: Record<string, string> = { PENDING_PAYMENT: 'bg-red-400', PAID: 'bg-blue-400', PREPARING: 'bg-amber-400', READY: 'bg-green-400', DELIVERED: 'bg-neutral-300' }
const ESTADO_BADGE: Record<string, string> = { PENDING_PAYMENT: 'bg-red-50 text-red-700', PAID: 'bg-blue-50 text-blue-700', PREPARING: 'bg-amber-50 text-amber-700', READY: 'bg-green-50 text-green-700', DELIVERED: 'bg-neutral-100 text-neutral-500' }
const ESTADO_LEFT: Record<string, string> = { PENDING_PAYMENT: 'border-l-red-300', PAID: 'border-l-blue-300', PREPARING: 'border-l-amber-300', READY: 'border-l-green-300', DELIVERED: 'border-l-neutral-200' }

// Duplicado YA RESUELTO (JC 28/11): la decisión de Luci está tomada y no queda nada por hacer → sale de la lista, de los contadores y de los importes de Caja.
// SE QUEDA a la vista mientras haya algo pendiente: stock sin devolver (hay que repetir la acción) o reembolso de Mercado Pago sin gestionar.
// El pedido NO se borra ni se cancela (CTO 14/11): conserva su registro en la base y en Ventas del admin.
function duplicadoResuelto(p: { revision?: { estado: string; stock_devuelto?: boolean; reembolso_pendiente?: boolean; reembolso_gestionado_at?: string | null } | null }): boolean {
  const r = p.revision
  return !!r && r.estado === 'DUPLICADO' && r.stock_devuelto === true && !(r.reembolso_pendiente && !r.reembolso_gestionado_at)
}
function formatPrecio(n: number) { return `$${Number(n).toLocaleString('es-AR')}` }
// Fase 6.5: nombre de la cuenta receptora DEL SNAPSHOT del pedido (identidad
// histórica congelada al cobrar) — jamás se reconstruye desde la config actual.
function horaRetiroDe(p: Pedido): string | null {
  if (!p.hora_retiro || (p.tipo_pedido !== 'takeaway' && p.tipo_pedido !== 'delivery')) return null
  return new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(p.hora_retiro))
}

function cuentaDe(p: Pedido): string | null {
  if (p.metodo_pago === 'transferencia') return p.cuenta_transfer?.nombre ?? null
  if (p.metodo_pago === 'mp') return p.cuenta_mp?.nombre ?? null
  return null
}
function tiempoRelativo(ts: string) {
  return new Date(ts).toLocaleTimeString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) + ' hs'
}

// Comprobante de transferencia. La URL es FIRMADA y vence (10 min): se pide al abrir el pedido y se vuelve a pedir si falla o vence.
function ComprobanteCaptura({ dispositivoId, pedidoId, variante }: { dispositivoId: string; pedidoId: string; variante: 'panel' | 'tarjeta' }) {
  const [url, setUrl] = useState<string | null>(null)
  const [estado, setEstado] = useState<'cargando' | 'ok' | 'archivado' | 'error'>('cargando')
  const [motivo, setMotivo] = useState('')
  const [intento, setIntento] = useState(0)
  useEffect(() => {
    let vigente = true
    ;(async () => {
      try {
        const r = await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivoId, accion: 'captura_url', pedido_id: pedidoId }) })
        const d = await r.json().catch(() => null)
        if (!vigente) return
        // PDF histórico (único caso): se informa y listo. Sin URL, sin visor, sin enlace ni descarga.
        if (r.ok && normalizarTipoCaptura(d?.tipo) === 'pdf_archivado') { setUrl(null); setEstado('archivado'); return }
        if (!r.ok || !d?.url) { setMotivo(r.status === 404 ? 'El comprobante no está disponible desde este dispositivo (puede ser de otra sucursal).' : 'No se pudo cargar el comprobante.'); setEstado('error'); return }
        setUrl(d.url as string); setEstado('ok')
      } catch {
        if (!vigente) return
        setMotivo('Sin conexión: no se pudo cargar el comprobante.'); setEstado('error')
      }
    })()
    return () => { vigente = false }
  }, [dispositivoId, pedidoId, intento])
  const reintentar = () => { setEstado('cargando'); setUrl(null); setIntento(n => n + 1) }
  const caja = variante === 'panel' ? 'mb-3 bg-blue-50 rounded-2xl border border-blue-100 p-4' : 'mb-4 bg-blue-50 border border-blue-100 rounded-xl px-4 py-3'
  return (
    <div className={caja}>
      <p className="text-xs text-blue-500 font-semibold mb-1">📎 Comprobante de transferencia</p>
      {estado === 'cargando' && <p className="text-xs text-neutral-400 py-6 text-center">Cargando comprobante…</p>}
      {estado === 'archivado' && <p className="text-xs text-neutral-500 py-3 text-center">{TEXTO_PDF_ARCHIVADO}</p>}
      {estado === 'ok' && url && (
        <a href={url} target="_blank" rel="noopener noreferrer">
          <img src={url} alt="Comprobante"
            onError={() => { setMotivo('La imagen no se pudo mostrar (el enlace dura 10 minutos).'); setEstado('error') }}
            className="w-full max-h-64 object-contain rounded-xl border border-blue-100 bg-white cursor-zoom-in" />
        </a>
      )}
      {estado === 'error' && (
        <div className="text-center py-3">
          <p className="text-xs text-neutral-500 mb-2">{motivo}</p>
          <button type="button" onClick={reintentar} className="text-xs font-semibold text-blue-600 border border-blue-200 rounded-lg px-3 py-1.5 hover:bg-blue-100">Reintentar</button>
        </div>
      )}
    </div>
  )
}

export default function VistaCaja({ dispositivo, sesion, deviceToken }: { dispositivo: Dispositivo; sesion: SesionOperador; deviceToken: string }) {
  const [pedidos, setPedidos] = useState<Pedido[]>([])
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<'activos' | 'nuevo' | 'historial' | 'mesas'>('activos')
  // ── Modo MESA (F2): cobro de cuentas ──
  const [cobroCuenta, setCobroCuenta] = useState<string | null>(null) // mesa_cuenta_id en cobro
  const [selPedidosCobro, setSelPedidosCobro] = useState<Record<string, boolean>>({})
  const [pagosCobro, setPagosCobro] = useState<{ metodo: 'efectivo' | 'debito' | 'credito' | 'transferencia'; monto: string }[]>([{ metodo: 'efectivo', monto: '' }])
  const [cobrandoMesa, setCobrandoMesa] = useState(false)
  const [errorCobroMesa, setErrorCobroMesa] = useState<string | null>(null)
  // FA-1 — receptor fiscal opt-in ("Con CUIT"): sin tocarlo, flujo idéntico
  const [conCuit, setConCuit] = useState(false)
  const [rCuit, setRCuit] = useState('')
  const [rRazon, setRRazon] = useState('')
  const [rCond, setRCond] = useState(1)
  const [rDetalle, setRDetalle] = useState('')
  const [rCant, setRCant] = useState(1)
  // Wake Lock: mientras esta pantalla de operación esté abierta, la pantalla
  // del dispositivo NO se suspende (si se suspendiera, el navegador congela el
  // polling y el sonido de pedidos nuevos llega tarde). Se re-adquiere al volver
  // de una pestaña oculta. En navegadores sin soporte, no hace nada.
  useEffect(() => {
    let lock: { release: () => Promise<void> } | null = null
    async function pedirWakeLock() {
      try {
        const nav = navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }
        if (nav.wakeLock) lock = await nav.wakeLock.request('screen')
      } catch { /* sin soporte o denegado: seguimos sin lock */ }
    }
    pedirWakeLock()
    const onVis = () => { if (document.visibilityState === 'visible') pedirWakeLock() }
    document.addEventListener('visibilitychange', onVis)
    return () => { document.removeEventListener('visibilitychange', onVis); lock?.release().catch(() => {}) }
  }, [])
  const [historialFecha, setHistorialFecha] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }))
  const [historialPedidos, setHistorialPedidos] = useState<Pedido[]>([])
  const [historialLoading, setHistorialLoading] = useState(false)
  const [historialSeleccionado, setHistorialSeleccionado] = useState<Pedido | null>(null)
  const [seleccionado, setSeleccionado] = useState<Pedido | null>(null)
  const [procesando, setProcesando] = useState(false)
  const [entregado, setEntregado] = useState(false)
  const [modalComprobante, setModalComprobante] = useState(false)
  const [nombreCliente, setNombreCliente] = useState('')
  const [generandoTicket, setGenerandoTicket] = useState(false)
  const [filtroEstado, setFiltroEstado] = useState<string | null>(null)
  const [colaboradores, setColaboradores] = useState<Colaborador[]>([])
  // Identidad visual (GO CTO 29/09): el emoji vive en colaboradores — acá se
  // resuelve por id contra la lista del polling. Sin fila (cadete borrado) = 🛵.
  const emojiCadete = (id?: string | null) => (id && colaboradores.find(c => c.id === id)?.emoji_reparto) || '🛵'
  const [modalAsignar, setModalAsignar] = useState(false)
  // ═══ REPARTO V1: mapa general de cadetes (solo caja, F3) ═══
  const [repartoOn, setRepartoOn] = useState(false)
  const [modalMapa, setModalMapa] = useState(false)
  const [pedidosSeleccionados, setPedidosSeleccionados] = useState<string[]>([])
  const [colaboradorSeleccionado, setColaboradorSeleccionado] = useState<string>('')
  const [asignando, setAsignando] = useState(false)
  const verTodas = sesion.operador.sucursal_id === null
  const [deliveryPausado, setDeliveryPausado] = useState<boolean | null>(null)
  const [stockAlertas, setStockAlertas] = useState<{ agotados: number; bajos: number; items?: { nombre: string; cantidad: number }[] } | null>(null)
  const [stockAbierto, setStockAbierto] = useState(false)

  useEffect(() => {
    fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'delivery_pausado_get' }) })
      .then(r => r.json())
      .then(d => setDeliveryPausado(d.pausado ?? null))
      .catch(() => setDeliveryPausado(null))
  }, [dispositivo.id])

  async function togglePausaDelivery() {
    if (deliveryPausado === null) return
    const nuevo = !deliveryPausado
    setDeliveryPausado(nuevo)
    await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'delivery_pausado_set', pausado: nuevo }) })
  }

  async function cargarHistorial(fecha: string) {
    setHistorialLoading(true)
    setHistorialSeleccionado(null)
    const rh = await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'historial', fecha, verTodas }) })
    const dh = await rh.json()
    setHistorialPedidos((dh.pedidos ?? []) as Pedido[])
    setHistorialLoading(false)
  }

  // ══ 9c — COMANDA AUTOMÁTICA (switch por sucursal) ══
  const [comandaAuto, setComandaAuto] = useState(false)
  const comandaAutoRef = useRef(false)
  const comandaEnCurso = useRef<Set<string>>(new Set())
  useEffect(() => { comandaAutoRef.current = comandaAuto }, [comandaAuto])

  // Claim idempotente: el server elige UN ganador (a prueba de polling)
  async function marcarComanda(pedidoId: string): Promise<boolean> {
    try {
      const r = await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'comanda_claim', pedido_id: pedidoId }) })
      const d = await r.json(); return !!d?.claimed
    } catch { return false }
  }
  // Vía automática: misma ventana de vista previa que la manual. Requisito
  // operativo del puesto de caja: permitir pop-ups del dominio (una sola vez).
  async function comandaAutomatica(pedidoId: string) {
    if (comandaEnCurso.current.has(pedidoId)) return
    comandaEnCurso.current.add(pedidoId)
    try { if (await marcarComanda(pedidoId)) await imprimirComanda(pedidoId) }
    finally { comandaEnCurso.current.delete(pedidoId) }
  }

  // ══ 9g — TICKET AUTOMÁTICO (switch por sucursal, calco del patrón comanda) ══
  const [ticketAuto, setTicketAuto] = useState(false)
  const ticketAutoRef = useRef(false)
  const ticketEnCurso = useRef<Set<string>>(new Set())
  useEffect(() => { ticketAutoRef.current = ticketAuto }, [ticketAuto])
  // Config fiscal (fuente ÚNICA existente — orden CTO: sin listas paralelas):
  // qué métodos facturan y si la facturación está activa, para la espera-CAE.
  const factRef = useRef<{ activa: boolean; metodos: string[] }>({ activa: false, metodos: [] })
  useEffect(() => {
    fetch(`/api/facturacion/emitir?empresa_id=${dispositivo.empresa_id}`)
      .then(r => r.json())
      .then(d => { factRef.current = { activa: !!d?.activa, metodos: Array.isArray(d?.metodos) ? d.metodos : [] } })
      .catch(() => {})
  }, [dispositivo.empresa_id])

  async function marcarTicket(pedidoId: string): Promise<boolean> {
    try {
      const r = await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'ticket_claim', pedido_id: pedidoId }) })
      const d = await r.json(); return !!d?.claimed
    } catch { return false }
  }
  async function ticketAutomatico(pedidoId: string) {
    if (ticketEnCurso.current.has(pedidoId)) return
    ticketEnCurso.current.add(pedidoId)
    try { if (await marcarTicket(pedidoId)) await imprimirTicket(pedidoId) }
    finally { ticketEnCurso.current.delete(pedidoId) }
  }
  // ¿Este pedido ya está listo para su ticket automático?
  // no facturable → al toque · facturable → factura emitida, o timeout 45s
  // desde el cobro (imprime "sin validez" y la reimpresión posterior sale
  // fiscal sola — comportamiento existente del ticket route).
  function listoParaTicket(p: Pedido): boolean {
    const facturable = factRef.current.activa && factRef.current.metodos.includes(p.metodo_pago ?? '')
    if (!facturable) return true
    if ((p.facturas ?? []).some(f => f.estado === 'emitida')) return true
    const cobradoHace = Date.now() - new Date(p.updated_at ?? Date.now()).getTime()
    return cobradoHace > 45000
  }

  // ══ MARINA-1: CIERRE DE CAJA DEL TURNO (orden CTO + corrección JC: se hace
  // DESDE CAJA; el admin de Ventas queda como historial/respaldo) ══
  const METODOS_CIERRE = [
    { key: 'efectivo', label: '💵 Efectivo' }, { key: 'transferencia', label: '📲 Transferencia' },
    { key: 'mp', label: '💳 Mercado Pago' }, { key: 'debito', label: '💳 Débito' }, { key: 'credito', label: '💳 Crédito' },
  ] as const
  const [modalCierre, setModalCierre] = useState(false)
  const [declarados, setDeclarados] = useState<Record<string, string>>({})
  // El cierre lo firma el OPERADOR de la sesión (mismo PIN que firma cobros)
  const [conteo, setConteo] = useState<Record<number, string>>({})
  const [conteoAbierto, setConteoAbierto] = useState(false)
  const BILLETES = [20000, 10000, 2000, 1000, 500, 200, 100] as const
  const totalConteo = BILLETES.reduce((a, b) => a + b * (parseInt(conteo[b] ?? '') || 0), 0)
  const [obsCierre, setObsCierre] = useState('')
  const [guardandoCierre, setGuardandoCierre] = useState(false)
  // SEMÁNTICA CTO 19/09: el cierre corta DESDE EL ÚLTIMO CIERRE VÁLIDO (o desde
  // el inicio si nunca hubo) — turnos sin cerrar se ACUMULAN, jamás se inventan
  // cierres. V1: el corte filtra por nacimiento del pedido (created_at); el
  // timestamp exacto de cobro llega con 1.b (extracciones/cuadre por tramo).
  const [pedidosCierre, setPedidosCierre] = useState<{ total: number; metodo_pago: string | null; descuento_cobro?: number | null }[]>([])
  const [desdeCorte, setDesdeCorte] = useState<string | null>(null)
  const [cargandoCierre, setCargandoCierre] = useState(false)
  async function abrirCierre() {
    setModalCierre(true); setCargandoCierre(true)
    const sb = createClient()
    const { data: ult } = await sb.from('cierres_caja').select('created_at')
      .eq('sucursal_id', dispositivo.sucursal_id).order('created_at', { ascending: false }).limit(1).maybeSingle()
    const corte = ult?.created_at ?? null
    setDesdeCorte(corte)
    let q = sb.from('pedidos').select('total, metodo_pago, descuento_cobro')
      .eq('sucursal_id', dispositivo.sucursal_id)
      .in('estado', ['PAID', 'PREPARING', 'READY', 'DELIVERED'])
    if (corte) q = q.gt('created_at', corte)
    const { data } = await q
    setPedidosCierre((data ?? []) as { total: number; metodo_pago: string | null; descuento_cobro?: number | null }[])
    setCargandoCierre(false)
  }
  // PR-DM: el sistema cuenta lo COBRADO — total menos descuento (0 en casi todos)
  const totalSistema = (met: string) => pedidosCierre.filter(p => p.metodo_pago === met).reduce((a, p) => a + Number(p.total) - Number(p.descuento_cobro ?? 0), 0)
  async function guardarCierre() {
    setGuardandoCierre(true)
    const sistema: Record<string, number> = {}
    for (const { key } of METODOS_CIERRE) sistema[key] = totalSistema(key)
    const decl: Record<string, number> = {}
    let diferencia = 0
    for (const { key } of METODOS_CIERRE) if ((declarados[key] ?? '') !== '') { decl[key] = parseFloat(declarados[key]) || 0; diferencia += decl[key] - sistema[key] }
    const { error } = await createClient().from('cierres_caja').insert({
      empresa_id: dispositivo.empresa_id, sucursal_id: dispositivo.sucursal_id,
      fecha: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }),
      totales_sistema: sistema, totales_declarados: decl, diferencia,
      observaciones: obsCierre || null, cerrado_por: sesion?.operador?.nombre ?? null,
    })
    setGuardandoCierre(false)
    if (error) { avisar(error.code === '23505' ? 'La caja de hoy ya fue cerrada.' : 'No se pudo guardar: ' + error.message); return }
    setModalCierre(false); setDeclarados({}); setObsCierre(''); setConteo({}); setConteoAbierto(false)
    avisar('✓ Caja cerrada. El cierre quedó registrado.')
  }

  // ══ 9b — ARQUEO DE STOCK (GO CTO): conteo CIEGO del operador → PENDIENTE →
  // el admin confirma en Ventas. La mutación viaja SIEMPRE por ajustar_stock
  // en modo DELTA (físico − teórico_snapshot) → los movimientos posteriores
  // al snapshot SOBREVIVEN — la semántica anti-bomba definida por el CTO. ══
  const [modalArqueo, setModalArqueo] = useState(false)
  const [arqCats, setArqCats] = useState<{ id: string; nombre: string }[]>([])
  const [arqProds, setArqProds] = useState<{ id: string; producto_id: string; presentacion_id: string | null; nombre: string; categoria_id: string }[]>([])
  const [arqAlcance, setArqAlcance] = useState<string>('completo')
  const [arqFisico, setArqFisico] = useState<Record<string, string>>({})
  const [arqObs, setArqObs] = useState('')
  const [arqGuardando, setArqGuardando] = useState(false)
  // R1 (21/10): el navegador YA NO lee ni escribe arqueos_stock / arqueo_items / producto_stock.
  // Todo pasa por /api/operacion/arqueo, que valida dispositivo (token), sesión y operador;
  // empresa, sucursal, quién contó y el stock teórico los decide el SERVIDOR.
  async function llamarArqueo(accion: 'preparar' | 'guardar', extra: Record<string, unknown> = {}) {
    try {
      const res = await fetch('/api/operacion/arqueo', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accion, device_token: deviceToken, session_id: sesion.session_id, ...extra }),
      })
      const data = await res.json().catch(() => ({}))
      return { ok: res.ok, status: res.status, data }
    } catch {
      return { ok: false, status: 0, data: { error: 'Error de conexión' } as Record<string, unknown> }
    }
  }
  async function abrirArqueo() {
    setModalArqueo(true); setArqAlcance('completo'); setArqFisico({}); setArqObs('')
    const r = await llamarArqueo('preparar')
    if (!r.ok) { avisar('No se pudo abrir el arqueo: ' + (typeof r.data?.error === 'string' ? r.data.error : 'error de conexión')); setModalArqueo(false); return }
    if (r.data.pendiente) { avisar('Ya hay un arqueo PENDIENTE de esta sucursal esperando confirmación del admin.'); setModalArqueo(false); return }
    setArqCats((r.data.categorias ?? []) as { id: string; nombre: string }[])
    setArqProds((r.data.productos ?? []) as { id: string; producto_id: string; presentacion_id: string | null; nombre: string; categoria_id: string }[])
  }
  const arqLista = arqProds.filter(p => arqAlcance === 'completo' || p.categoria_id === arqAlcance)
  async function guardarArqueo9b() {
    const cargados = arqLista.filter(p => (arqFisico[p.id] ?? '') !== '')
    if (cargados.length === 0) return
    // Validación visual (el servidor la repite): stock entero, 0 o más
    const items = cargados.map(p => ({ producto_id: p.producto_id, presentacion_id: p.presentacion_id, fisico: Number(arqFisico[p.id]) }))
    if (items.some(i => !Number.isInteger(i.fisico) || i.fisico < 0)) {
      avisar('Las cantidades deben ser números enteros, 0 o más.')
      return
    }
    setArqGuardando(true)
    // El teórico lo toma el servidor AL GUARDAR (snapshot); el delta del admin
    // preserva cualquier movimiento posterior (semántica CTO sin cambios).
    const r = await llamarArqueo('guardar', { alcance: arqAlcance, observaciones: arqObs || null, items })
    setArqGuardando(false)
    if (!r.ok) { avisar('No se pudo guardar: ' + (typeof r.data?.error === 'string' ? r.data.error : 'error de conexión')); return }
    setModalArqueo(false)
    avisar(`✓ Conteo guardado (${cargados.length} productos). Queda PENDIENTE para confirmación del admin.`)
  }

  const cargarPedidos = useCallback(async () => {
    const rp = await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'pedidos_hoy', verTodas }) })
    const dp = await rp.json()
    if (dp?.stock_alertas) setStockAlertas(dp.stock_alertas)
    // Timbre por id nuevo (Etapa 2): antes sonaba con el INSERT crudo de
    // `pedidos`; con el libro de versiones el detector es el refetch mismo —
    // pedido nunca visto = suena, llegue por Realtime o por polling.
    {
      const nuevos = ((dp.pedidos ?? []) as Pedido[]).filter(p => !duplicadoResuelto(p))
      if (idsVistosRef.current !== null) {
        if (nuevos.some(p => !idsVistosRef.current!.has(p.id))) reproducirSonido()
      }
      idsVistosRef.current = new Set(nuevos.map(p => p.id))
    }
    setPedidos(((dp.pedidos ?? []) as Pedido[]).filter(p => !duplicadoResuelto(p)))
    // 9c: sucursal con comanda automática → PREPARING sin comanda = imprimir
    if (typeof dp?.comanda_auto === 'boolean') { setComandaAuto(dp.comanda_auto); comandaAutoRef.current = dp.comanda_auto }
    if (comandaAutoRef.current) {
      for (const p of (dp.pedidos ?? []) as Pedido[]) {
        if ((p.estado === 'PREPARING' || p.estado === 'READY') && !p.comanda_impresa_at) comandaAutomatica(p.id)
      }
    }
    // 9g: ticket automático — cobrado (mesa EXCLUIDA de V1) + sin claim +
    // listo (espera-CAE resuelta). El claim del server decide el único ganador.
    if (typeof dp?.ticket_auto === 'boolean') { setTicketAuto(dp.ticket_auto); ticketAutoRef.current = dp.ticket_auto }
    if (ticketAutoRef.current) {
      for (const p of (dp.pedidos ?? []) as Pedido[]) {
        if (p.numero_mesa == null && (p.estado === 'PREPARING' || p.estado === 'READY' || p.estado === 'DELIVERED') && !p.ticket_impreso_at && listoParaTicket(p)) {
          ticketAutomatico(p.id)
        }
      }
    }
    setColaboradores((dp.colaboradores ?? []) as Colaborador[])
    setRepartoOn(dp.reparto_on === true)
    // Pedidos con comprobante fiscal (no se pueden eliminar)
    try {
      const rf = await fetch(`/api/facturacion/nc?empresa_id=${dispositivo.empresa_id}`)
      const df = await rf.json()
      if (Array.isArray(df?.pedido_ids)) setFacturados(new Set(df.pedido_ids))
      if (df?.tipos) setTiposFiscales(df.tipos)
    } catch { /* si falla, el server-side de eliminar protege igual */ }
    setLoading(false)
  }, [dispositivo, verTodas])

  // Ref para evitar closure stale en Realtime
  const cargarPedidosRef = useRef(cargarPedidos)
  useEffect(() => { cargarPedidosRef.current = cargarPedidos }, [cargarPedidos])

  const pedidosCountRef = useRef(0)
  const idsVistosRef = useRef<Set<string> | null>(null)

  // Toggle de sonido POR DISPOSITIVO (JC 19/09): default ON = comportamiento
  // histórico (Lucía sigue con timbre sin tocar nada). Persistido local.
  const [sonidoActivo, setSonidoActivo] = useState(true)
  useEffect(() => {
    try { if (localStorage.getItem('caja-sonido') === 'off') setSonidoActivo(false) } catch {}
  }, [])
  const sonidoRef = useRef(true)
  useEffect(() => {
    sonidoRef.current = sonidoActivo
    try { localStorage.setItem('caja-sonido', sonidoActivo ? 'on' : 'off') } catch {}
  }, [sonidoActivo])

  function reproducirSonido() {
    if (!sonidoRef.current) return  // silenciado en este dispositivo
    try {
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.type = 'sine'
      osc.frequency.setValueAtTime(880, ctx.currentTime)
      osc.frequency.setValueAtTime(660, ctx.currentTime + 0.1)
      gain.gain.setValueAtTime(0.3, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4)
      osc.start(ctx.currentTime)
      osc.stop(ctx.currentTime + 0.4)
    } catch {}
  }

  useEffect(() => {
    cargarPedidos()
    const supabase = createClient()
    // ETAPA 2 (GO CTO): el canal escucha pedidos_version — tabla mínima con
    // emisión GARANTIZADA por construcción (RLS de lectura trivial, expone solo
    // versión+fecha). Invalidación → refetch; el sonido lo decide el refetch.
    const channel = supabase.channel(`caja-${dispositivo.sucursal_id}-${Date.now()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'pedidos_version', filter: `sucursal_id=eq.${dispositivo.sucursal_id}` }, () => {
        cargarPedidosRef.current()
      })
      .subscribe(status => { if (status === 'SUBSCRIBED') cargarPedidosRef.current() })  // reconexión = puesta al día
    const alDespertar = () => { if (document.visibilityState === 'visible') cargarPedidosRef.current() }  // pestaña despierta = al día
    document.addEventListener('visibilitychange', alDespertar)
    // Polling: QUEDA INTACTO en esta etapa por orden CTO — red de seguridad
    // mientras el canal nuevo certifica su matriz. Su destino se decide en un
    // ciclo separado, con datos.
    const poll = setInterval(() => cargarPedidosRef.current(), 7000)
    return () => { supabase.removeChannel(channel); document.removeEventListener('visibilitychange', alDespertar); clearInterval(poll) }
  }, [dispositivo])

  useEffect(() => {
    if (seleccionado) {
      const actualizado = pedidos.find(p => p.id === seleccionado.id)
      if (actualizado) setSeleccionado(actualizado)
    }
  }, [pedidos, seleccionado])

  async function asignarCadete() {
    if (!colaboradorSeleccionado || !pedidosSeleccionados.length) return
    setAsignando(true)
    await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'asignar_cadete', pedido_ids: pedidosSeleccionados, colaborador_id: colaboradorSeleccionado }) })
    // JC 29/09: se ELIMINÓ la impresión de comanda al asignar — era el diseño
    // pre-app (papelito para el cadete) y encima salía la comanda de cocina,
    // sin dirección. Hoy el cadete tiene la app con dirección y 📋 copiar.
    // La comanda de COCINA sigue con su circuito propio (automática al
    // PREPARING o botón Reimprimir) — esto no la toca.
    setAsignando(false)
    setModalAsignar(false)
    setPedidosSeleccionados([])
    setColaboradorSeleccionado('')
    cargarPedidos()
  }

  // Borrable: todo estado salvo cobrado (PAID/DELIVERED) y salvo pedidos con comprobante
  // fiscal (factura o NC): esos no se eliminan nunca. Server-side valida igual.
  const [eliminando, setEliminando] = useState(false)
  const [facturados, setFacturados] = useState<Set<string>>(new Set())
  const [tiposFiscales, setTiposFiscales] = useState<Record<string, 'factura' | 'nc'>>({})
  // E1: espejo EXACTO de la regla del server (/api/pedidos/eliminar, post-9c):
  // solo lo NO cobrado se borra — pendiente, o mesa aún sin pagar. El server
  // sigue siendo la autoridad; esto solo evita ofrecer un botón que rebota.
  function esBorrable(p: Pedido) {
    return !p.revision && (p.estado === 'PENDING_PAYMENT' || (p.numero_mesa != null && p.pagado === false)) && !facturados.has(p.id)
  }
  function BadgeTakeaway({ p }: { p: Pedido }) {
    if (p.tipo_pedido !== 'takeaway') return null
    return <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-teal-50 text-teal-700">🥡 Take Away</span>
  }
  function BadgeMesa({ p }: { p: Pedido }) {
    if (p.numero_mesa == null) return null
    return <>
      <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-violet-50 text-violet-700">🪑 Mesa {p.numero_mesa}{p.nombre_cliente ? ` — ${p.nombre_cliente}` : ''}</span>
      {p.pagado === false && (p.tipo_pedido === 'delivery' && p.metodo_pago === 'efectivo'
        ? <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-amber-50 text-amber-600">💵 Cobra el cadete</span>
        : <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-red-50 text-red-600">Por cobrar</span>)}
    </>
  }
  function BadgeFiscal({ id }: { id: string }) {
    const t = tiposFiscales[id]
    if (!t) return null
    return t === 'nc'
      ? <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-neutral-100 text-neutral-500">NC emitida</span>
      : <span className="text-xs px-2 py-0.5 rounded-full font-semibold bg-blue-50 text-blue-700">🧾 Facturado</span>
  }
  async function eliminarPedido(p: Pedido, desdeHistorial: boolean) {
    if (!(await confirmar(`¿Eliminar el pedido #${p.numero_pedido}? Esta acción no se puede deshacer.`, { peligro: true, confirmarLabel: 'Eliminar' }))) return
    setEliminando(true)
    const res = await fetch('/api/pedidos/eliminar', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pedido_id: p.id, dispositivo_id: dispositivo.id, operador_id: sesion?.operador.id }),
    })
    setEliminando(false)
    if (res.ok) {
      if (desdeHistorial) { setHistorialSeleccionado(null); cargarHistorial(historialFecha) }
      else { setSeleccionado(null); cargarPedidos() }
    } else {
      const d = await res.json().catch(() => null)
      avisar(d?.error ?? 'No se pudo eliminar el pedido')
    }
  }

  // Impresión por iframe oculto: el popup-blocker mataba el window.open del
  // disparo AUTOMÁTICO (sin gesto de usuario) y la comanda moría muda.
  function imprimirHtml(html: string) {
    const frame = document.createElement('iframe')
    frame.style.position = 'fixed'; frame.style.right = '0'; frame.style.bottom = '0'
    frame.style.width = '0'; frame.style.height = '0'; frame.style.border = '0'
    document.body.appendChild(frame)
    const doc = frame.contentDocument
    if (!doc) { document.body.removeChild(frame); return }
    const disparo = '<script>window.onload=function(){setTimeout(function(){window.print()},150)};window.onafterprint=function(){parent.postMessage("coneos_print_done","*")}</' + 'script>'
    doc.open(); doc.write(html + disparo); doc.close()
    setTimeout(() => { try { document.body.removeChild(frame) } catch {} }, 60000)
  }

  async function imprimirComanda(pedidoId: string) {
    const res = await fetch('/api/comprobantes/comanda', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pedido_id: pedidoId }),
    })
    if (res.ok) imprimirHtml(await res.text())
  }

  async function imprimirTicket(pedidoId: string, nombre?: string) {
    setGenerandoTicket(true)
    const res = await fetch('/api/comprobantes/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pedido_id: pedidoId, nombre_cliente: nombre || null }),
    })
    setGenerandoTicket(false)
    if (res.ok) imprimirHtml(await res.text())
    setModalComprobante(false)
    setNombreCliente('')
  }

  // Facturación automática: la dispara el server en /api/pedidos/estado al cobrar
  // (según auto_facturar + metodos_auto del cliente). La caja ya no emite por su cuenta.

  // Fix desfase con muchos pedidos: al elegir un pedido, el panel de detalle vuelve arriba
  const detalleRef = useRef<HTMLDivElement>(null)
  useEffect(() => { detalleRef.current?.scrollTo({ top: 0 }) }, [seleccionado?.id])

  function handleTicketBtn(pedido: Pedido) {
    const metodo = pedido.metodo_pago ?? ''
    if (metodo === 'efectivo') {
      // Efectivo: ticket directo sin preguntar
      imprimirTicket(pedido.id)
    } else {
      // Transferencia / MP: preguntar si quiere comprobante
      setModalComprobante(true)
    }
  }

  // FA-1: validación de CUIT (estructural + dígito verificador)
  function cuitValido(cuit: string): boolean {
    const d = (cuit ?? '').replace(/\D/g, '')
    if (d.length !== 11) return false
    const mult = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2]
    const suma = mult.reduce((a, m, i) => a + m * Number(d[i]), 0)
    const resto = 11 - (suma % 11)
    const dv = resto === 11 ? 0 : resto === 10 ? 9 : resto
    return dv === Number(d[10])
  }
  // Receptor completo o nada (doc + condición + razón social); detalle opcional
  function receptorActivo() {
    if (!conCuit) return null
    if (!cuitValido(rCuit) || !rRazon.trim()) return null
    return { doc_nro: rCuit.replace(/\D/g, ''), cond_iva: rCond, razon_social: rRazon.trim(), detalle_facturable: rDetalle.trim() || null }
  }
  const receptorListo = !conCuit || !!receptorActivo()
  function resetReceptor() { setConCuit(false); setRCuit(''); setRRazon(''); setRCond(1); setRDetalle(''); setRCant(1) }

  // ANTI-DUPLICADO (01/11): cobrar un delivery / take away factura solo y sin
  // vuelta atrás (anular = NC). Antes de marcar PAGADO se busca otro pedido del
  // mismo teléfono, mismo total y mismo tipo, dentro de ±30 min. Si lo hay, se
  // pide confirmación explícita. Si la búsqueda falla, NO bloquea el cobro.
  async function confirmarSiHayRepetido(pedidoId: string): Promise<boolean> {
    try {
      const p = pedidos.find(x => x.id === pedidoId) ?? (seleccionado?.id === pedidoId ? seleccionado : null)
      if (!p || (p.tipo_pedido !== 'delivery' && p.tipo_pedido !== 'takeaway')) return true
      const digitos = (v: unknown) => String(v ?? '').replace(/\D/g, '')
      const tel = digitos(p.datos_delivery?.telefono)
      if (tel.length < 6) return true
      const t0 = new Date(p.created_at).getTime()
      const { data } = await createClient().from('pedidos')
        .select('id, numero_pedido, estado, created_at, datos_delivery')
        .eq('tipo_pedido', p.tipo_pedido).eq('total', p.total).neq('id', p.id).neq('estado', 'CANCELLED')
        .gte('created_at', new Date(t0 - 30 * 60000).toISOString()).lte('created_at', new Date(t0 + 30 * 60000).toISOString())
      const otro = (data ?? []).find(o => digitos((o.datos_delivery as { telefono?: string } | null)?.telefono) === tel)
      if (!otro) return true
      const tOtro = new Date(otro.created_at).getTime()
      const min = Math.max(1, Math.round(Math.abs(tOtro - t0) / 60000))
      const est: Record<string, string> = { PENDING_PAYMENT: 'pendiente de pago', PAID: 'cobrado', PREPARING: 'en preparación', READY: 'listo', DELIVERED: 'entregado' }
      return await confirmar(`El pedido #${otro.numero_pedido} (${est[otro.estado] ?? otro.estado}) es del mismo teléfono y por el mismo total, cargado ${min} min ${tOtro < t0 ? 'antes' : 'después'}. Si es el mismo pedido repetido, NO lo cobres: cobrar emite la factura al instante y solo se anula con nota de crédito. Eliminá este pedido y cobrá uno solo.`,
        { titulo: '⚠️ Posible pedido repetido', confirmarLabel: 'Es otro pedido — cobrar', cancelarLabel: 'No cobrar', peligro: true })
    } catch { return true }
  }

  // ══ CAMBIO DE MEDIO DE PAGO (JC 16/12) — Caja corrige el medio real ══
  const nombreMedio = (m: string | null | undefined) => m === 'efectivo' ? '💵 Efectivo' : m === 'transferencia' ? '📲 Transferencia' : m === 'debito' ? '💳 Débito' : m === 'credito' ? '💳 Crédito' : '📱 Mercado Pago'
  const medioCambiable = (m: string | null | undefined): m is 'efectivo' | 'transferencia' => m === 'efectivo' || m === 'transferencia'
  // Confirmación con las consecuencias fiscales, para que el operador sepa qué pasa.
  async function confirmarCambioMedio(p: Pedido, hasta: 'efectivo' | 'transferencia', yaCobrado: boolean): Promise<boolean> {
    const seFactura = factRef.current.activa && factRef.current.metodos.includes(hasta)
    const facturado = (p.facturas ?? []).some(f => f.estado === 'emitida')
    let efecto = ''
    if (hasta === 'transferencia' && seFactura && !facturado) efecto = ' Se factura automáticamente.'
    else if (hasta === 'efectivo' && facturado && !seFactura) efecto = ' El pedido ya estaba facturado: se emite la Nota de Crédito automáticamente.'
    else if (hasta === 'efectivo') efecto = ' No se factura.'
    // Caso fiscal delicado: ya hay factura y se paga en efectivo → se anula con Nota de Crédito (no se deshace).
    if (hasta === 'efectivo' && facturado && !seFactura) {
      return await confirmar(
        `El pedido #${p.numero_pedido} YA ESTÁ FACTURADO (figura como ${nombreMedio(p.metodo_pago)}). Si se pagó en efectivo, se emite ahora la Nota de Crédito que anula la factura. Esto NO se puede deshacer. ¿Confirmás que se pagó en efectivo?`,
        { titulo: '⚠️ Se emite una Nota de Crédito', confirmarLabel: 'Sí, se pagó en efectivo — emitir NC', cancelarLabel: 'No, dejar como está', peligro: true })
    }
    return await confirmar(
      `${yaCobrado ? 'El pedido figura como' : 'El cliente eligió'} ${nombreMedio(p.metodo_pago)}. ¿Se ${yaCobrado ? 'pagó' : 'cobra'} en ${nombreMedio(hasta)}?${efecto}`,
      { titulo: 'Cambiar medio de pago', confirmarLabel: `Sí, es ${hasta === 'efectivo' ? 'efectivo' : 'transferencia'}`, cancelarLabel: 'No, cancelar', peligro: false })
  }
  // Cobrar un pedido pendiente con el medio REAL (efectivo/transferencia)
  async function medioAlCobrar(p: Pedido, hasta: 'efectivo' | 'transferencia'): Promise<{ ok: boolean; metodoReal?: 'efectivo' | 'transferencia' }> {
    if (!medioCambiable(p.metodo_pago) || p.metodo_pago === hasta) return { ok: true }
    if (!(await confirmarCambioMedio(p, hasta, false))) return { ok: false }
    return { ok: true, metodoReal: hasta }
  }
  // Corregir el medio de un pedido ya cobrado
  async function cambiarMedioPostCobro(p: Pedido, hasta: 'efectivo' | 'transferencia') {
    if (!(await confirmarCambioMedio(p, hasta, true))) return
    setProcesando(true)
    try {
      const res = await fetch('/api/pedidos/medio-pago', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedido_id: p.id, metodo_nuevo: hasta, operador_id: sesion.operador.id }),
      })
      const d = await res.json().catch(() => null)
      cargarPedidosRef.current()
      if (!res.ok || !d?.ok) { await avisar(d?.error ?? 'No se pudo cambiar el medio de pago.', { titulo: 'No se cambió' }); return }
      setSeleccionado(prev => prev && prev.id === p.id ? { ...prev, metodo_pago: hasta } : prev)
      if (d.aviso) await avisar(d.aviso, { titulo: 'Revisá la factura' })
    } finally { setProcesando(false) }
  }

  async function cambiarEstado(pedidoId: string, estadoNuevo: string, receptor?: ReturnType<typeof receptorActivo>, metodoReal?: 'efectivo' | 'transferencia'): Promise<boolean> {
    if (estadoNuevo === 'PAID' && !(await confirmarSiHayRepetido(pedidoId))) return false
    setProcesando(true)
    if (estadoNuevo === 'DELIVERED') setEntregado(false)
    const resEstado = await fetch('/api/pedidos/estado', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pedido_id: pedidoId, estado_nuevo: estadoNuevo, operador_id: sesion.operador.id, ...(receptor ? { receptor } : {}), ...(metodoReal ? { metodo_real: metodoReal } : {}) }),
    })
    // Cambio de medio al cobrar rechazado por el server: nada se cobró.
    if (metodoReal && !resEstado.ok && resEstado.status !== 409) {
      const dErr = await resEstado.json().catch(() => null)
      cargarPedidosRef.current(); setProcesando(false)
      await avisar(dErr?.error ?? 'No se pudo cobrar con ese medio de pago.', { titulo: 'No se cobró' })
      return false
    }
    // COMPUERTA DE REVISIÓN DE DUPLICADO (CTO 14/11): el servidor rechazó el avance (409 REVISION_DUPLICADO). Nada se cobró ni se preparó:
    // no seguir con comanda/ticket (los llamadores usan este false) y mostrar la Revisión.
    if (resEstado.status === 409) {
      const dEstado = await resEstado.json().catch(() => null)
      if (dEstado?.codigo === 'REVISION_DUPLICADO') {
        cargarPedidosRef.current(); setProcesando(false)
        await avisar(dEstado.error, { titulo: 'Pedido en revisión' })
        return false
      }
    }
    if (receptor) resetReceptor()
    cargarPedidosRef.current()
    setProcesando(false)
    if (estadoNuevo === 'DELIVERED') {
      setEntregado(true)
      setTimeout(() => {
        setEntregado(false)
        setSeleccionado(null)
      }, 1800)
    }
    return true
  }

  // FA-1: bloque "Con CUIT" (compartido por cobro de pedido y de mesa)
  function bloqueCuit() {
    return (
      <div className="mb-2">
        <button onClick={() => conCuit ? resetReceptor() : setConCuit(true)}
          className={`text-xs font-bold px-3 py-1.5 rounded-full transition-colors ${conCuit ? 'bg-neutral-800 text-white' : 'bg-neutral-100 text-neutral-500 hover:bg-neutral-200'}`}>
          🧾 Con CUIT {conCuit ? '✓' : ''}
        </button>
        {conCuit && (
          <div className="mt-2 space-y-2 bg-neutral-50 rounded-xl p-3 border border-neutral-100">
            <input value={rCuit} onChange={e => setRCuit(e.target.value)} placeholder="CUIT (11 dígitos)" inputMode="numeric"
              className={`w-full border rounded-lg px-3 py-2 text-sm ${rCuit && !cuitValido(rCuit) ? 'border-red-300 bg-red-50' : 'border-neutral-200'}`} />
            {rCuit && !cuitValido(rCuit) && <p className="text-xs text-red-500">CUIT inválido (verificá los 11 dígitos)</p>}
            <input value={rRazon} onChange={e => setRRazon(e.target.value)} placeholder="Razón social"
              className="w-full border border-neutral-200 rounded-lg px-3 py-2 text-sm" />
            <select value={rCond} onChange={e => setRCond(Number(e.target.value))}
              className="w-full border border-neutral-200 rounded-lg px-3 py-2 text-sm bg-white">
              <option value={1}>Responsable Inscripto</option>
              <option value={6}>Monotributo</option>
              <option value={4}>IVA Exento</option>
              <option value={5}>Consumidor Final</option>
            </select>
            <div className="flex items-center gap-1.5 flex-wrap">
              <input value={rDetalle} onChange={e => setRDetalle(e.target.value)} placeholder="Detalle resumido (opcional)"
                className="flex-1 min-w-[140px] border border-neutral-200 rounded-lg px-3 py-2 text-sm" />
              <input type="number" min={1} value={rCant} onChange={e => setRCant(Math.max(1, Number(e.target.value) || 1))}
                className="w-14 border border-neutral-200 rounded-lg px-2 py-2 text-sm text-center" />
              {['Cena', 'Almuerzo', 'Menú'].map(sug => (
                <button key={sug} onClick={() => setRDetalle(`${sug} x${rCant}`)}
                  className="text-xs px-2 py-1 rounded-full bg-white border border-neutral-200 text-neutral-500 hover:bg-neutral-100">{sug}</button>
              ))}
            </div>
            <p className="text-xs text-neutral-400">El comprobante sale a nombre del CUIT{rDetalle.trim() ? ' y con el detalle resumido en lugar de los productos' : ''}.</p>
          </div>
        )}
      </div>
    )
  }

  async function cobrarMesa(totalSel: number) {
    const ids = Object.entries(selPedidosCobro).filter(([, v]) => v).map(([k]) => k)
    if (ids.length === 0 || cobrandoMesa) return
    // Una línea vacía (cualquiera) = "el resto"; más de una vacía no se puede resolver
    const vacias = pagosCobro.filter(pg => pg.monto === '').length
    if (vacias > 1) { setErrorCobroMesa('Dejá vacía solo una línea (la del resto) o poné todos los montos'); return }
    const cargado = pagosCobro.reduce((a, x) => a + (Number(x.monto) || 0), 0)
    const resto = Math.round((totalSel - cargado) * 100) / 100
    const pagos = pagosCobro.map(pg => ({
      metodo: pg.metodo,
      monto: pg.monto === '' ? resto : Number(pg.monto) || 0,
    }))
    const suma = pagos.reduce((a, p) => a + p.monto, 0)
    if (Math.abs(suma - totalSel) > 0.01) { setErrorCobroMesa(`Los pagos suman ${formatPrecio(suma)} y lo seleccionado es ${formatPrecio(totalSel)}`); return }
    if (pagos.some(p => p.monto <= 0)) { setErrorCobroMesa(vacias === 1 ? 'Los montos cargados ya cubren el total — sacá la línea vacía o bajá algún monto' : 'Hay montos en cero'); return }
    const receptor = receptorActivo()
    if (conCuit && !receptor) { setErrorCobroMesa('Completá un CUIT válido y la razón social'); return }
    setCobrandoMesa(true)
    setErrorCobroMesa(null)
    try {
      const res = await fetch('/api/mesa/cobrar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedido_ids: ids, pagos, ...(receptor ? { receptor } : {}) }),
      })
      const d = await res.json()
      if (!res.ok) { setErrorCobroMesa(d.error ?? 'No se pudo cobrar'); setCobrandoMesa(false); return }
      setCobroCuenta(null)
      setSelPedidosCobro({})
      setPagosCobro([{ metodo: 'efectivo', monto: '' }])
      resetReceptor()
      cargarPedidosRef.current()
      setCobrandoMesa(false)
      cargarPedidos()
    } catch {
      setErrorCobroMesa('Error de conexión')
      setCobrandoMesa(false)
    }
  }

  async function imprimirTicketCuenta(cuentaId: string) {
    const win = window.open('about:blank', '_blank', 'width=400,height=600')
    const res = await fetch('/api/comprobantes/ticket-cuenta', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mesa_cuenta_id: cuentaId }),
    })
    if (res.ok) {
      const html = await res.text()
      if (win) { win.document.write(html); win.document.close() }
    } else { win?.close() }
  }

  const tabs = [
    { key: 'PENDING_PAYMENT', label: 'Pendientes', short: 'Pend.' },
    { key: 'PREPARING', label: 'Preparando', short: 'Prep.' },
    { key: 'READY', label: 'Listos', short: 'List.' },
  ]
  const counts = tabs.reduce((acc, t) => ({ ...acc, [t.key]: pedidos.filter(p => p.estado === t.key).length }), {} as Record<string, number>)
  const pedidosFiltrados = filtroEstado ? pedidos.filter(p => p.estado === filtroEstado) : pedidos

  // Resumen del día: solo plata COBRADA. Los pedidos de mesa "por cobrar"
  // (pagado=false) quedan afuera del total y se muestran como pendiente aparte.
  const calcResumen = (lista: Pedido[]) => {
    // JC 29/09: el efectivo de delivery en la calle (pagado=false) NO suma
    // hasta que el cadete entrega — recién ahí la plata existe.
    const cobrados = lista.filter(p => p.estado !== 'PENDING_PAYMENT' && p.estado !== 'CANCELLED' && p.pagado !== false)
    const sum = (arr: Pedido[], f: (p: Pedido) => number) => arr.reduce((a, p) => a + f(p), 0)
    // PR-DM: la plata que EXISTE es total - descuento_cobro (0 en casi todos)
    const neto = (p: Pedido) => Number(p.total) - Number(p.descuento_cobro ?? 0)
    const envios = sum(cobrados, p => Number(p.costo_envio ?? 0))
    const total = sum(cobrados, neto)
    const kiosk = cobrados.filter(p => p.tipo_pedido !== 'delivery' && p.tipo_pedido !== 'mesa' && p.tipo_pedido !== 'takeaway' && p.tipo_pedido !== 'caja')
    const takeaway = cobrados.filter(p => p.tipo_pedido === 'takeaway')
    const delivery = cobrados.filter(p => p.tipo_pedido === 'delivery')
    const mesa = cobrados.filter(p => p.tipo_pedido === 'mesa')
    const caja = cobrados.filter(p => p.tipo_pedido === 'caja') // Fase 5: venta manual de mostrador
    return {
      cantidad: cobrados.length,
      total,
      productos: total - envios,
      envios,
      kiosk: sum(kiosk, neto),
      deliveryProductos: sum(delivery, p => neto(p) - Number(p.costo_envio ?? 0)),
      mesa: sum(mesa, neto),
      kioskCant: kiosk.length,
      deliveryCant: delivery.length,
      mesaCant: mesa.length,
      takeaway: sum(takeaway, neto),
      takeawayCant: takeaway.length,
      caja: sum(caja, neto),
      cajaCant: caja.length,
      mesaPorCobrar: sum(lista.filter(p => p.numero_mesa != null && p.pagado === false), p => Number(p.total)),
      ...(() => {
        // Por método: si el pedido tiene desglose (pago dividido de mesa), suma
        // cada parte a su medio; si no, todo el total a su metodo_pago.
        const por: Record<string, number> = { efectivo: 0, transferencia: 0, mp: 0, debito: 0, credito: 0 }
        for (const p of cobrados) {
          if (p.pedido_pagos && p.pedido_pagos.length > 0) {
            for (const pg of p.pedido_pagos) por[pg.metodo] = (por[pg.metodo] ?? 0) + Number(pg.monto)
          } else if (p.metodo_pago && por[p.metodo_pago] !== undefined) {
            por[p.metodo_pago] += neto(p)
          }
        }
        return { efectivo: por.efectivo, transferencia: por.transferencia, mp: por.mp, debito: por.debito, credito: por.credito }
      })(),
    }
  }
  // MODO DISCRETO (JC 19/09, "ojito de banco"): oculta los ACUMULADOS de la
  // barra contra miradas del mostrador. El precio del pedido que se cobra se
  // ve SIEMPRE. Preferencia recordada por dispositivo.
  const [ocultarImportes, setOcultarImportes] = useState(false)
  useEffect(() => { try { setOcultarImportes(localStorage.getItem('coneos_caja_ocultar') === '1') } catch {} }, [])
  function toggleOcultar() {
    setOcultarImportes(v => { try { localStorage.setItem('coneos_caja_ocultar', v ? '0' : '1') } catch {}; return !v })
  }
  const fmtBarra = (n: number) => ocultarImportes ? '$•••••' : formatPrecio(n)

  const resumen = calcResumen(pedidos)
  const resumenHist = calcResumen(historialPedidos)

  // Cuentas de mesa abiertas (agrupando los pedidos del día)
  const cuentasMesa = (() => {
    const map = new Map<string, { cuentaId: string; numeroMesa: number; pedidos: Pedido[] }>()
    for (const p of pedidos) {
      if (p.mesa_cuenta_id == null || p.numero_mesa == null) continue
      if (!map.has(p.mesa_cuenta_id)) map.set(p.mesa_cuenta_id, { cuentaId: p.mesa_cuenta_id, numeroMesa: p.numero_mesa, pedidos: [] })
      map.get(p.mesa_cuenta_id)!.pedidos.push(p)
    }
    return [...map.values()]
      .map(c => ({
        ...c,
        total: c.pedidos.reduce((a, p) => a + Number(p.total), 0),
        pendiente: c.pedidos.filter(p => p.pagado === false).reduce((a, p) => a + Number(p.total), 0),
        nombres: [...new Set(c.pedidos.map(p => p.nombre_cliente).filter(Boolean))] as string[],
        desde: c.pedidos.reduce((min, p) => p.created_at < min ? p.created_at : min, c.pedidos[0].created_at),
      }))
      .sort((a, b) => a.numeroMesa - b.numeroMesa)
  })()
  const cuentasAbiertas = cuentasMesa.filter(c => c.pendiente > 0)
  const cuentasCerradasHoy = cuentasMesa.filter(c => c.pendiente === 0)

  return (
    <div className="h-dvh flex flex-col overflow-hidden">
      <div className="flex bg-white border-b border-neutral-100 px-4 gap-0.5">
        <button onClick={() => { setTab('activos'); setFiltroEstado(null) }}
          className={`flex items-center gap-2 px-4 py-3 text-sm font-semibold border-b-2 transition-colors ${tab === 'activos' && !filtroEstado ? 'border-neutral-800 text-neutral-900' : 'border-transparent text-neutral-400'}`}>
          <ShoppingBag className="h-4 w-4" />
          Todos
          {pedidos.length > 0 && <span className="bg-neutral-800 text-white text-xs font-bold px-1.5 py-0.5 rounded-full">{pedidos.length}</span>}
        </button>
        {tabs.map(t => counts[t.key] > 0 && (
          <button key={t.key} onClick={() => { setTab('activos'); setFiltroEstado(t.key) }}
            className={`flex items-center gap-1.5 px-3 py-3 text-sm font-semibold border-b-2 transition-colors ${filtroEstado === t.key ? 'border-neutral-800 text-neutral-900' : 'border-transparent text-neutral-400'}`}>
            <span className={`w-2 h-2 rounded-full ${ESTADO_DOT[t.key]}`} />
            <span className="hidden md:inline">{t.label}</span>
            <span className="md:hidden">{t.short}</span>
            <span className="text-xs font-bold">{counts[t.key]}</span>
          </button>
        ))}
        {(cuentasAbiertas.length > 0 || cuentasCerradasHoy.length > 0) && (
          <button onClick={() => { setTab('mesas'); setFiltroEstado(null) }}
            className={`flex items-center gap-1.5 px-3 py-3 text-sm font-semibold border-b-2 transition-colors ${tab === 'mesas' ? 'border-violet-500 text-violet-700' : 'border-transparent text-neutral-400'}`}>
            🪑 <span className="hidden md:inline">Mesas</span>
            {cuentasAbiertas.length > 0 && <span className="text-xs font-bold bg-violet-100 text-violet-700 px-1.5 py-0.5 rounded-full">{cuentasAbiertas.length}</span>}
          </button>
        )}
        <div className="flex-1" />
        {stockAlertas && (stockAlertas.agotados > 0 || stockAlertas.bajos > 0) && (
          <div className="relative hidden sm:flex self-center">
            <button onClick={() => setStockAbierto(v => !v)}
              className="flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-semibold bg-amber-50 text-amber-700 border border-amber-200 hover:bg-amber-100 transition-colors"
              title="Ver qué productos hay que reponer">
              📦 {stockAlertas.agotados > 0 ? `${stockAlertas.agotados} sin stock` : ''}{stockAlertas.agotados > 0 && stockAlertas.bajos > 0 ? ' · ' : ''}{stockAlertas.bajos > 0 ? `${stockAlertas.bajos} bajo` : ''}
            </button>
            {stockAbierto && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setStockAbierto(false)} />
                <div className="absolute right-0 top-full mt-2 z-50 w-64 bg-white rounded-xl border border-neutral-200 shadow-lg overflow-hidden">
                  <p className="px-4 py-2.5 text-xs font-bold text-neutral-500 border-b border-neutral-100 bg-neutral-50">📦 Para reponer</p>
                  {(stockAlertas.items ?? []).map((it, i) => (
                    <div key={i} className="px-4 py-2.5 flex items-center justify-between border-b border-neutral-50 last:border-0">
                      <span className="text-sm font-semibold text-neutral-700 truncate">{it.nombre}</span>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-bold flex-shrink-0 ml-2 ${it.cantidad === 0 ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>
                        {it.cantidad === 0 ? 'Agotado' : `${it.cantidad} u.`}
                      </span>
                    </div>
                  ))}
                  <p className="px-4 py-2 text-[11px] text-neutral-400 bg-neutral-50">La reposición se carga desde el admin (Catálogo → 📦)</p>
                </div>
              </>
            )}
          </div>
        )}
        {repartoOn && colaboradores.length > 0 && (
          <button onClick={() => setModalMapa(true)} title="Mapa de cadetes en reparto"
            className="p-2 rounded-lg border border-neutral-200 text-neutral-400 hover:border-neutral-400 hover:text-neutral-700 transition-colors text-base leading-none">
            🗺️
          </button>
        )}
        {deliveryPausado !== null && (
          <button onClick={togglePausaDelivery}
            title={deliveryPausado ? 'Reactivar delivery' : 'Pausar delivery (mal tiempo)'}
            className={`flex items-center gap-1.5 px-3 py-3 text-sm font-semibold border-b-2 border-transparent transition-colors ${deliveryPausado ? 'text-blue-600' : 'text-neutral-300 hover:text-neutral-500'}`}>
            <CloudRain className="h-4 w-4" />
            <span className="hidden md:inline">{deliveryPausado ? 'Delivery pausado' : 'Pausar delivery'}</span>
          </button>
        )}
          <button onClick={async () => { const nuevo = !comandaAuto; setComandaAuto(nuevo); comandaAutoRef.current = nuevo; await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'comanda_auto_set', valor: nuevo }) }) }}
            title={comandaAuto ? 'Comanda automática ACTIVADA: se imprime sola al confirmarse cada pago' : 'Comanda automática desactivada: impresión a botón, como siempre'}
            className={`flex items-center gap-1.5 px-3 py-3 text-sm font-semibold border-b-2 border-transparent transition-colors ${comandaAuto ? 'text-green-600' : 'text-neutral-300 hover:text-neutral-500'}`}>
            🖨️<span className="hidden md:inline">Comanda auto</span>
          </button>
          <button onClick={async () => { const nuevo = !ticketAuto; setTicketAuto(nuevo); ticketAutoRef.current = nuevo; await fetch('/api/operacion/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dispositivo_id: dispositivo.id, accion: 'ticket_auto_set', valor: nuevo }) }) }}
            title={ticketAuto ? 'Ticket automático ACTIVADO: se imprime solo al confirmarse cada pago (espera la factura si corresponde)' : 'Ticket automático desactivado: impresión desde los botones, como siempre'}
            className={`flex items-center gap-1.5 px-3 py-3 text-sm font-semibold border-b-2 border-transparent transition-colors ${ticketAuto ? 'text-green-600' : 'text-neutral-300 hover:text-neutral-500'}`}>
            🧾<span className="hidden md:inline">Ticket auto</span>
          </button>
          <button onClick={abrirCierre} title="Cierre de caja del turno: contado vs sistema, por método"
            className="flex items-center gap-1.5 px-3 py-3 text-sm font-semibold border-b-2 border-transparent text-neutral-300 hover:text-neutral-600 transition-colors">
            🔒<span className="hidden md:inline">Cierre</span>
          </button>
          <button onClick={abrirArqueo} title="Arqueo de stock: conteo físico ciego → el admin confirma"
            className="flex items-center gap-1.5 px-3 py-3 text-sm font-semibold border-b-2 border-transparent text-neutral-300 hover:text-neutral-600 transition-colors">
            📦<span className="hidden md:inline">Arqueo</span>
          </button>
          <button onClick={() => setSonidoActivo(v => !v)}
            title={sonidoActivo ? 'Sonido de pedidos activado en este dispositivo — tocá para silenciar' : 'Sonido silenciado en este dispositivo — tocá para activar'}
            className={`flex items-center gap-1.5 px-3 py-3 text-sm font-semibold border-b-2 border-transparent transition-colors ${sonidoActivo ? 'text-neutral-500 hover:text-neutral-700' : 'text-neutral-300 hover:text-neutral-600'}`}>
            {sonidoActivo ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
            <span className="hidden md:inline">{sonidoActivo ? 'Sonido' : 'Silencio'}</span>
          </button>
        <button onClick={() => { setTab('historial'); cargarHistorial(historialFecha) }}
          className={`flex items-center gap-2 px-4 py-3 text-sm font-semibold border-b-2 transition-colors ${tab === 'historial' ? 'border-neutral-800 text-neutral-900' : 'border-transparent text-neutral-400'}`}>
          <History className="h-4 w-4" />
          <span className="hidden md:inline">Historial</span>
        </button>
        <button onClick={() => setTab('nuevo')}
          className={`flex items-center gap-2 px-4 py-3 text-sm font-semibold border-b-2 transition-colors ${tab === 'nuevo' ? 'border-neutral-800 text-neutral-900' : 'border-transparent text-neutral-400'}`}>
          <Plus className="h-4 w-4" />
          Nuevo
        </button>
      </div>

      {tab === 'activos' && resumen.cantidad > 0 && (
        <div className="flex items-center gap-x-4 gap-y-1 flex-wrap bg-neutral-800 text-white px-4 py-2 text-xs">
          <button onClick={toggleOcultar} title={ocultarImportes ? 'Mostrar importes' : 'Ocultar importes (modo discreto)'} className="text-base leading-none hover:opacity-70 transition-opacity">{ocultarImportes ? '🙈' : '👁️'}</button>
          <span className="font-black text-sm">{fmtBarra(resumen.total)}</span>
          <span className="text-neutral-400">{resumen.cantidad} pedidos</span>
          <span className="text-neutral-500">|</span>
          <span><span className="text-neutral-400">Kiosk</span> <b>{fmtBarra(resumen.kiosk)}</b> <span className="text-neutral-500">({resumen.kioskCant})</span></span>
          <span><span className="text-neutral-400">Delivery</span> <b>{fmtBarra(resumen.deliveryProductos)}</b> <span className="text-neutral-500">({resumen.deliveryCant})</span></span>
          <span><span className="text-neutral-400">Envíos</span> <b>{fmtBarra(resumen.envios)}</b></span>
          {resumen.mesa > 0 && <span><span className="text-neutral-400">Mesas</span> <b>{fmtBarra(resumen.mesa)}</b> <span className="text-neutral-500">({resumen.mesaCant})</span></span>}{resumen.takeawayCant > 0 && <span><span className="text-neutral-400">🥡 Take Away</span> <b>{fmtBarra(resumen.takeaway)}</b> <span className="text-neutral-500">({resumen.takeawayCant})</span></span>}{resumen.cajaCant > 0 && <span><span className="text-neutral-400">🧾 Caja</span> <b>{fmtBarra(resumen.caja)}</b> <span className="text-neutral-500">({resumen.cajaCant})</span></span>}
          {resumen.mesaPorCobrar > 0 && <span className="text-red-300">🪑 Por cobrar <b>{fmtBarra(resumen.mesaPorCobrar)}</b></span>}
          <span className="text-neutral-500">|</span>
          <span>💵 <b>{fmtBarra(resumen.efectivo)}</b></span>
          <span>📱 <b>{fmtBarra(resumen.transferencia)}</b></span>
          {resumen.mp > 0 && <span>🔵 <b>{fmtBarra(resumen.mp)}</b></span>}
          {resumen.debito > 0 && <span>💳 <span className="text-neutral-400">Déb</span> <b>{fmtBarra(resumen.debito)}</b></span>}
          {resumen.credito > 0 && <span>💳 <span className="text-neutral-400">Créd</span> <b>{fmtBarra(resumen.credito)}</b></span>}
        </div>
      )}

      {tab === 'historial' ? (
        <div className="flex-1 flex flex-col overflow-hidden bg-neutral-50">
          {/* Resumen del día consultado: total y desglose por canal (cantidad y pesos) */}
          {historialPedidos.length > 0 && (
            <div className="bg-neutral-800 text-white px-4 py-2 flex items-center gap-x-4 gap-y-1 flex-wrap text-sm">
              <span className="font-black text-base">{formatPrecio(resumenHist.total)}</span>
              <span className="text-neutral-400">{resumenHist.cantidad} pedidos</span>
              <span className="text-neutral-600">|</span>
              <span><span className="text-neutral-400">Kiosk</span> <b>{formatPrecio(resumenHist.kiosk)}</b> <span className="text-neutral-500">({resumenHist.kioskCant})</span></span>
              <span><span className="text-neutral-400">Delivery</span> <b>{formatPrecio(resumenHist.deliveryProductos)}</b> <span className="text-neutral-500">({resumenHist.deliveryCant})</span></span>
              {resumenHist.envios > 0 && <span><span className="text-neutral-400">Envíos</span> <b>{formatPrecio(resumenHist.envios)}</b></span>}
              {resumenHist.mesaCant > 0 && <span><span className="text-neutral-400">Mesas</span> <b>{formatPrecio(resumenHist.mesa)}</b> <span className="text-neutral-500">({resumenHist.mesaCant})</span></span>}{resumenHist.takeawayCant > 0 && <span><span className="text-neutral-400">🥡 Take Away</span> <b>{formatPrecio(resumenHist.takeaway)}</b> <span className="text-neutral-500">({resumenHist.takeawayCant})</span></span>}{resumenHist.cajaCant > 0 && <span><span className="text-neutral-400">🧾 Caja</span> <b>{formatPrecio(resumenHist.caja)}</b> <span className="text-neutral-500">({resumenHist.cajaCant})</span></span>}
              {resumenHist.mesaPorCobrar > 0 && <span className="text-red-300">🪑 Por cobrar <b>{formatPrecio(resumenHist.mesaPorCobrar)}</b></span>}
              <div className="flex-1" />
              {resumenHist.efectivo > 0 && <span>💵 <b>{formatPrecio(resumenHist.efectivo)}</b></span>}
              {resumenHist.transferencia > 0 && <span>🏦 <b>{formatPrecio(resumenHist.transferencia)}</b></span>}
              {resumenHist.mp > 0 && <span>🔵 <b>{formatPrecio(resumenHist.mp)}</b></span>}
              {resumenHist.debito > 0 && <span>💳 <span className="text-neutral-400">Déb</span> <b>{formatPrecio(resumenHist.debito)}</b></span>}
              {resumenHist.credito > 0 && <span>💳 <span className="text-neutral-400">Créd</span> <b>{formatPrecio(resumenHist.credito)}</b></span>}
            </div>
          )}
          {/* Header historial con selector de fecha */}
          <div className="bg-white border-b border-neutral-100 px-4 py-3 flex items-center gap-3">
            <button onClick={() => { const d = new Date(historialFecha + 'T12:00:00'); d.setDate(d.getDate() - 1); const f = d.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }); setHistorialFecha(f); cargarHistorial(f) }}
              className="p-2 hover:bg-neutral-100 rounded-xl transition-colors">
              <ChevronLeft className="h-5 w-5 text-neutral-500" />
            </button>
            <input type="date" value={historialFecha}
              onChange={e => { setHistorialFecha(e.target.value); cargarHistorial(e.target.value) }}
              className="flex-1 text-center font-bold text-neutral-800 bg-transparent border-none outline-none text-sm" />
            <button onClick={() => { const d = new Date(historialFecha + 'T12:00:00'); d.setDate(d.getDate() + 1); const f = d.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }); setHistorialFecha(f); cargarHistorial(f) }}
              className="p-2 hover:bg-neutral-100 rounded-xl transition-colors">
              <ChevronRight className="h-5 w-5 text-neutral-500" />
            </button>
          </div>

          {historialLoading ? (
            <div className="flex-1 flex items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-neutral-300" /></div>
          ) : (
            <div className="flex-1 flex overflow-hidden">
              {/* Lista pedidos historial */}
              <div className="w-64 border-r border-neutral-100 flex flex-col overflow-hidden bg-white">
                {/* Resumen del día */}
                {historialPedidos.length > 0 && (() => {
                  // Misma cuenta que la barra de arriba (calcResumen): solo plata
                  // COBRADA, neto de descuento, con pagos divididos (fix 19/10).
                  const r = resumenHist
                  return (
                    <div className="px-3 py-3 border-b border-neutral-100 bg-neutral-50">
                      <p className="text-xs font-bold text-neutral-500 mb-2">{r.cantidad} pedidos — {formatPrecio(r.total)}</p>
                      <div className="space-y-1">
                        {r.efectivo > 0 && <div className="flex justify-between text-xs"><span className="text-green-600 font-semibold">💵 Efectivo</span><span className="font-bold">{formatPrecio(r.efectivo)}</span></div>}
                        {r.transferencia > 0 && <div className="flex justify-between text-xs"><span className="text-blue-600 font-semibold">📲 Transfer.</span><span className="font-bold">{formatPrecio(r.transferencia)}</span></div>}
                        {r.mp > 0 && <div className="flex justify-between text-xs"><span className="text-sky-600 font-semibold">📱 MP</span><span className="font-bold">{formatPrecio(r.mp)}</span></div>}
                        {r.debito > 0 && <div className="flex justify-between text-xs"><span className="text-neutral-600 font-semibold">💳 Débito</span><span className="font-bold">{formatPrecio(r.debito)}</span></div>}
                        {r.credito > 0 && <div className="flex justify-between text-xs"><span className="text-neutral-600 font-semibold">💳 Crédito</span><span className="font-bold">{formatPrecio(r.credito)}</span></div>}
                      </div>
                    </div>
                  )
                })()}
                <div className="flex-1 overflow-y-auto">
                  {historialPedidos.length === 0 && <p className="text-center text-neutral-400 text-sm py-12">Sin pedidos este día</p>}
                  {historialPedidos.map(p => (
                    <button key={p.id} onClick={() => setHistorialSeleccionado(p)}
                      className={`w-full text-left px-4 py-3 border-b border-neutral-50 border-l-4 transition-colors ${historialSeleccionado?.id === p.id ? 'bg-neutral-50' : 'bg-white hover:bg-neutral-50/50'} ${ESTADO_LEFT[p.estado] ?? 'border-l-neutral-200'}`}>
                      <div className="flex items-center justify-between mb-1">
                        <span className="font-bold text-neutral-800">#{p.numero_pedido}</span>
                        <BadgeMesa p={p} /><BadgeTakeaway p={p} /><BadgeFiscal id={p.id} /><span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${ESTADO_BADGE[p.estado]}`}>{ESTADO_LABEL[p.estado]}</span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-xs text-neutral-400">{p.metodo_pago ?? '—'}{cuentaDe(p) ? ` · ${cuentaDe(p)}` : ''}</span>
                        <span className="text-xs font-bold text-neutral-600">{formatPrecio(Number(p.total) - Number(p.descuento_cobro ?? 0))}</span>
                      </div>
                      {p.colaborador_nombre && <p className="text-xs text-neutral-400 mt-0.5">{emojiCadete(p.colaborador_id)} {p.colaborador_nombre}</p>}
                    </button>
                  ))}
                </div>
              </div>

              {/* Detalle pedido historial */}
              <div className="flex-1 overflow-y-auto p-4">
                {!historialSeleccionado ? (
                  <div className="flex flex-col items-center justify-center h-full text-neutral-300 gap-3">
                    <History className="h-12 w-12" />
                    <p className="text-sm">Seleccioná un pedido</p>
                  </div>
                ) : (
                  <div className="max-w-sm mx-auto">
                    <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm p-4 mb-3">
                      <div className="flex items-center justify-between mb-3">
                        <h2 className="font-black text-2xl text-neutral-800">#{historialSeleccionado.numero_pedido}</h2>
                        <BadgeMesa p={historialSeleccionado} /><BadgeTakeaway p={historialSeleccionado} /><BadgeFiscal id={historialSeleccionado.id} /><span className={`text-xs px-2 py-1 rounded-full font-semibold ${ESTADO_BADGE[historialSeleccionado.estado]}`}>{ESTADO_LABEL[historialSeleccionado.estado]}</span>
                      </div>
                      <div className="space-y-2 mb-3">
                        {(() => {
                          // Igual que el detalle de Activos: combos bajo el nombre de la promo con
                          // componentes agrupados, y sueltos idénticos unidos (render-only)
                          const its = historialSeleccionado.pedido_items
                          const combos = new Map<string, PedidoItem[]>()
                          its.filter(it => it.combo_ref).forEach(it => { const a = combos.get(it.combo_ref!) ?? []; a.push(it); combos.set(it.combo_ref!, a) })
                          const sueltos = unificarSueltos(its.filter(it => !it.combo_ref))
                          return (<>
                            {[...combos.entries()].map(([ref, grupo]) => (
                              <div key={ref} className="border-b border-neutral-50 pb-2">
                                <div className="flex justify-between text-sm">
                                  <span className="font-semibold">🎁 {grupo[0].promo_nombre_snap ?? grupo[0].nombre_producto_snap}</span>
                                  <span className="font-bold">{formatPrecio(grupo.reduce((s, it) => s + Number(it.precio_snap), 0))}</span>
                                </div>
                                {agruparComponentes(grupo).map(({ it, n }) => (
                                  <div key={it.id} className="ml-2 mt-0.5">
                                    <p className="text-xs text-neutral-500">• {n > 1 ? `${n}× ` : ''}{it.nombre_presentacion_snap}</p>
                                    {it.pedido_item_opciones.length > 0 && (
                                      <p className="text-xs text-neutral-400 ml-2">{it.pedido_item_opciones.map(o => `${o.emoji_snap ?? ''} ${o.nombre_snap}`).join(' · ')}</p>
                                    )}
                                  </div>
                                ))}
                              </div>
                            ))}
                            {sueltos.map((item, i) => (
                              <div key={i} className="border-b border-neutral-50 pb-2">
                                <div className="flex justify-between text-sm">
                                  <span className="font-semibold">{item.cantidad}× {!item.nombre_producto_snap || item.nombre_producto_snap === item.nombre_presentacion_snap ? item.nombre_presentacion_snap : `${item.nombre_producto_snap} · ${item.nombre_presentacion_snap}`}</span>
                                  <span className="font-bold">{formatPrecio(Number(item.precio_snap) * item.cantidad)}</span>
                                </div>
                                {item.pedido_item_opciones.length > 0 && (
                                  <p className="text-xs text-neutral-400 mt-0.5">{item.pedido_item_opciones.map(o => `${o.emoji_snap ?? ''} ${o.nombre_snap}`).join(' · ')}</p>
                                )}
                              </div>
                            ))}
                          </>)
                        })()}
                      </div>
                      {Number(historialSeleccionado.costo_envio ?? 0) > 0 && (
                        <div className="flex justify-between text-sm text-neutral-500 mb-2">
                          <span>{historialSeleccionado.tipo_pedido === 'takeaway' ? '🥡 Servicio de retiro' : '🚚 Envío'}</span>
                          <span className="font-semibold">{formatPrecio(Number(historialSeleccionado.costo_envio))}</span>
                        </div>
                      )}
                      <div className="flex justify-between font-bold">
                        <span>{Number(historialSeleccionado.descuento_cobro ?? 0) > 0 ? 'Total cobrado' : 'Total'}</span><span>{formatPrecio(Number(historialSeleccionado.total) - Number(historialSeleccionado.descuento_cobro ?? 0))}</span>
                      </div>
                      {Number(historialSeleccionado.descuento_cobro ?? 0) > 0 && (
                        <div className="flex justify-between text-xs text-green-600 font-semibold">
                          <span>💵 {historialSeleccionado.descuento_cobro_detalle ?? 'Descuento'}</span>
                          <span>{formatPrecio(Number(historialSeleccionado.total))} −{formatPrecio(Number(historialSeleccionado.descuento_cobro))}</span>
                        </div>
                      )}
                      <p className="text-xs text-neutral-400 mt-1">Pago: {historialSeleccionado.metodo_pago ?? '—'}{cuentaDe(historialSeleccionado) ? ` · ${cuentaDe(historialSeleccionado)}` : ''}{horaRetiroDe(historialSeleccionado) ? ` · 🕐 ${horaRetiroDe(historialSeleccionado)}` : ''}</p>
                      {historialSeleccionado.colaborador_nombre && <p className="text-xs text-neutral-400">{emojiCadete(historialSeleccionado.colaborador_id)} {historialSeleccionado.colaborador_nombre}</p>}
                      {historialSeleccionado.notas && <p className="text-xs text-amber-600 mt-1">{historialSeleccionado.notas}</p>}
                      {esBorrable(historialSeleccionado) && (
                        <button onClick={() => eliminarPedido(historialSeleccionado, true)} disabled={eliminando}
                          className="w-full mt-3 py-2 flex items-center justify-center gap-2 border border-red-200 text-red-500 rounded-xl text-sm font-semibold hover:bg-red-50 transition-colors disabled:opacity-50">
                          <Trash2 className="h-4 w-4" /> Eliminar pedido
                        </button>
                      )}
                    </div>
                    {historialSeleccionado.tiene_captura && (
                      <ComprobanteCaptura key={historialSeleccionado.id} dispositivoId={dispositivo.id} pedidoId={historialSeleccionado.id} variante="panel" />
                    )}
                    {historialSeleccionado.datos_delivery && (() => {
                      const d = historialSeleccionado.datos_delivery as DatosDelivery
                      return (
                        <div className="bg-purple-50 rounded-2xl border border-purple-100 p-4 text-sm">
                          <p className="font-bold text-purple-700 mb-1">{historialSeleccionado.tipo_pedido === 'takeaway' ? '🥡 Datos del cliente' : '🛵 Datos delivery'}</p>
                          <p className="text-purple-700">{d.nombre}</p>
                          {d.direccion && <p className="text-purple-600">{d.direccion}{d.entre_calles ? ` (entre ${d.entre_calles})` : ''}</p>}
                          {d.telefono && <p className="text-purple-600">{d.telefono}</p>}
                        </div>
                      )
                    })()}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      ) : tab === 'mesas' ? (
        <div className="flex-1 overflow-y-auto bg-neutral-50 p-4">
          <div className="max-w-2xl mx-auto space-y-3">
            {cuentasAbiertas.map(c => {
              const pendientes = c.pedidos.filter(p => p.pagado === false)
              const enCobro = cobroCuenta === c.cuentaId
              const idsSel = Object.entries(selPedidosCobro).filter(([, v]) => v).map(([k]) => k)
              const totalSel = pendientes.filter(p => selPedidosCobro[p.id]).reduce((a, p) => a + Number(p.total), 0)
              return (
                <div key={c.cuentaId} className="bg-white rounded-2xl border border-neutral-100 shadow-sm p-4">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div>
                      <p className="text-lg font-black text-neutral-800">🪑 Mesa {c.numeroMesa}</p>
                      <p className="text-sm text-neutral-400">{c.nombres.join(', ') || 'Sin nombre'} · {c.pedidos.length} pedido{c.pedidos.length > 1 ? 's' : ''} · desde {new Date(c.desde).toLocaleTimeString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} hs</p>
                    </div>
                    <div className="text-right">
                      <p className="text-lg font-black text-neutral-800">{formatPrecio(c.total)}</p>
                      {c.pendiente < c.total && <p className="text-xs font-bold text-red-500">Pendiente {formatPrecio(c.pendiente)}</p>}
                    </div>
                  </div>

                  <div className="mt-3 space-y-1.5">
                    {enCobro && pendientes.length > 1 && (
                      <p className="text-xs text-neutral-400 mb-1">Destildá los pedidos que no entran en este cobro:</p>
                    )}
                    {c.pedidos.map(p => (
                      <div key={p.id} className="flex items-center gap-2.5 text-sm">
                        {enCobro && p.pagado === false ? (
                          <input type="checkbox" checked={!!selPedidosCobro[p.id]}
                            onChange={e => setSelPedidosCobro(prev => ({ ...prev, [p.id]: e.target.checked }))}
                            className="w-4 h-4 rounded flex-shrink-0" />
                        ) : (
                          <span className="w-4 flex-shrink-0 text-center">{p.pagado === false ? '·' : '✓'}</span>
                        )}
                        <span className={`flex-1 truncate ${p.pagado === false ? 'text-neutral-700 font-semibold' : 'text-neutral-400'}`}>
                          #{p.numero_pedido}{p.nombre_cliente ? ` — ${p.nombre_cliente}` : ''}
                          {p.pagado !== false && <span className="text-xs ml-1.5">({p.metodo_pago === 'mp' ? 'MP' : p.metodo_pago ?? 'pagado'})</span>}
                        </span>
                        <span className={p.pagado === false ? 'font-bold text-neutral-800' : 'text-neutral-400'}>{formatPrecio(Number(p.total) - Number(p.descuento_cobro ?? 0))}</span>
                      </div>
                    ))}
                  </div>

                  {enCobro ? (
                    <div className="mt-4 border-t border-neutral-100 pt-3">
                      <p className="text-xs font-semibold text-neutral-400 uppercase tracking-wide mb-2">Cobro {pagosCobro.length > 1 ? '(dividido)' : ''}</p>
                      <div className="space-y-2 mb-2">
                        {pagosCobro.map((pg, i) => (
                          <div key={i} className="flex items-center gap-1.5">
                            <div className="grid grid-cols-4 gap-1 flex-1">
                              {([['efectivo', '💵'], ['debito', '💳D'], ['credito', '💳C'], ['transferencia', '📱']] as const).map(([m, label]) => (
                                <button key={m} onClick={() => setPagosCobro(prev => prev.map((x, xi) => xi === i ? { ...x, metodo: m } : x))}
                                  className={`py-2 rounded-lg text-xs font-bold border transition-colors ${pg.metodo === m ? 'bg-neutral-800 text-white border-neutral-800' : 'bg-white text-neutral-400 border-neutral-200'}`}>
                                  {label}
                                </button>
                              ))}
                            </div>
                            <input type="number" inputMode="decimal"
                              placeholder={pg.monto === '' && pagosCobro.filter(x => x.monto === '').length === 1
                                ? `${Math.max(0, totalSel - pagosCobro.reduce((a, x) => a + (Number(x.monto) || 0), 0))}`
                                : '$'}
                              value={pg.monto}
                              onChange={e => setPagosCobro(prev => prev.map((x, xi) => xi === i ? { ...x, monto: e.target.value } : x))}
                              className="w-28 text-right font-bold rounded-lg border border-neutral-200 px-2 py-2 text-sm" />
                            {pagosCobro.length > 1 && (
                              <button onClick={() => setPagosCobro(prev => prev.filter((_, xi) => xi !== i))}
                                className="text-neutral-300 hover:text-red-500 px-1 font-bold">×</button>
                            )}
                          </div>
                        ))}
                      </div>
                      <button onClick={() => setPagosCobro(prev => [...prev, { metodo: 'efectivo', monto: '' }])}
                        className="text-xs font-semibold text-neutral-400 hover:text-neutral-600 mb-3">+ Dividir en otro medio</button>
                      {bloqueCuit()}
                      {errorCobroMesa && <p className="text-red-500 text-sm mb-2">{errorCobroMesa}</p>}
                      <div className="flex gap-2">
                        <button onClick={() => { setCobroCuenta(null); setSelPedidosCobro({}); setPagosCobro([{ metodo: 'efectivo', monto: '' }]); setErrorCobroMesa(null); resetReceptor() }}
                          className="px-4 py-3 rounded-xl border border-neutral-200 text-neutral-500 font-semibold text-sm">Cancelar</button>
                        <button onClick={() => cobrarMesa(totalSel)} disabled={idsSel.length === 0 || cobrandoMesa}
                          className="flex-1 py-3 rounded-xl bg-green-600 text-white font-bold disabled:opacity-40">
                          {cobrandoMesa ? 'Cobrando...' : `✓ Cobrar ${formatPrecio(totalSel)}`}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-4 flex gap-2">
                      <button onClick={() => imprimirTicketCuenta(c.cuentaId)}
                        className="px-4 py-3 rounded-xl border border-neutral-200 text-neutral-600 font-semibold text-sm">🖨️ Cuenta</button>
                      <button onClick={() => { setCobroCuenta(c.cuentaId); setSelPedidosCobro(Object.fromEntries(pendientes.map(p => [p.id, true]))); setPagosCobro([{ metodo: 'efectivo', monto: '' }]); setErrorCobroMesa(null) }}
                        className="flex-1 py-3 rounded-xl bg-green-600 text-white font-bold">💰 Cobrar {formatPrecio(c.pendiente)}</button>
                    </div>
                  )}
                </div>
              )
            })}
            {cuentasAbiertas.length === 0 && (
              <div className="text-center py-10 text-neutral-400">No hay mesas con cuenta abierta 🪑</div>
            )}
            {cuentasCerradasHoy.length > 0 && (
              <div className="pt-2">
                <p className="text-xs font-semibold text-neutral-400 uppercase tracking-wide mb-2">Cerradas hoy</p>
                <div className="space-y-1.5">
                  {cuentasCerradasHoy.map(c => (
                    <div key={c.cuentaId} className="bg-white rounded-xl border border-neutral-100 px-4 py-2.5 flex items-center gap-3">
                      <span className="text-sm font-bold text-neutral-500">🪑 Mesa {c.numeroMesa}</span>
                      <span className="text-xs text-neutral-400 flex-1 truncate">{c.nombres.join(', ')} · {c.pedidos.length} pedido{c.pedidos.length > 1 ? 's' : ''}</span>
                      <span className="text-sm font-bold text-neutral-600">{formatPrecio(c.total)}</span>
                      <span className="text-xs font-semibold text-green-600">✓ Cobrada</span>
                      <button onClick={() => imprimirTicketCuenta(c.cuentaId)}
                        className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-neutral-200 text-neutral-500 hover:text-neutral-700">🖨️ Cuenta</button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : tab === 'nuevo' ? (
        <NuevoPedido dispositivo={dispositivo} sesion={sesion} onPedidoCreado={() => setTab('activos')} />
      ) : (
        <div className="flex-1 flex overflow-hidden min-h-0">
          <div className="w-64 border-r border-neutral-100 flex flex-col overflow-hidden bg-white">
            <div className="flex items-center justify-between px-3 py-2 border-b border-neutral-50">
              <p className="text-xs font-semibold text-neutral-400">{pedidosFiltrados.length} pedido{pedidosFiltrados.length !== 1 ? 's' : ''}</p>
              <div className="flex items-center gap-1">
                {pedidosSeleccionados.length > 0 && (
                  <button onClick={() => setModalAsignar(true)}
                    className="flex items-center gap-1 px-2 py-1 bg-neutral-800 text-white text-xs font-semibold rounded-lg">
                    <Bike className="h-3 w-3" /> Asignar ({pedidosSeleccionados.length})
                  </button>
                )}
                <button onClick={cargarPedidos} className="p-1 text-neutral-300 hover:text-neutral-500 transition-colors"><RefreshCw className="h-3.5 w-3.5" /></button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto">
              {loading ? (
                <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-neutral-200" /></div>
              ) : pedidosFiltrados.length === 0 ? (
                <div className="flex flex-col items-center py-12 text-neutral-200">
                  <ShoppingBag className="h-8 w-8 mb-2" /><p className="text-xs">Sin pedidos</p>
                </div>
              ) : pedidosFiltrados.map(pedido => (
                <div key={pedido.id} className={`w-full text-left border-b border-neutral-50 border-l-4 transition-colors ${seleccionado?.id === pedido.id ? 'bg-neutral-50' : 'bg-white hover:bg-neutral-50/50'} ${pedido.revision ? (pedido.revision.estado === 'DUPLICADO' ? 'border-l-red-600 ring-1 ring-inset ring-red-200' : 'border-l-amber-500 ring-1 ring-inset ring-amber-300') : ESTADO_LEFT[pedido.estado]}`}>
                  {/* JC 29/09: asignable en curso — y en delivery-EFECTIVO
                      también recién llegado: asignar de una lo ACEPTA
                      (cobra el cadete, el Aceptar era trámite) */}
                  {pedido.tipo_pedido === 'delivery' && !pedido.revision && (pedido.estado === 'PREPARING' || pedido.estado === 'READY'
                    || (pedido.estado === 'PENDING_PAYMENT' && pedido.metodo_pago === 'efectivo')) && (
                    <div className="flex items-center gap-2 px-4 pt-2">
                      <input type="checkbox" checked={pedidosSeleccionados.includes(pedido.id)}
                        onChange={e => { e.stopPropagation(); setPedidosSeleccionados(prev => e.target.checked ? [...prev, pedido.id] : prev.filter(id => id !== pedido.id)) }}
                        className="w-4 h-4 rounded accent-neutral-800 cursor-pointer" />
                      <span className="text-xs text-neutral-400 font-medium">Seleccionar para asignar</span>
                    </div>
                  )}
                  <button onClick={() => { setSeleccionado(pedido); setEntregado(false) }} className="w-full text-left px-4 py-3">
                  <div className="flex items-center justify-between mb-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-bold text-neutral-800 text-base">#{pedido.numero_pedido}</span>
                      {pedido.tipo_pedido === 'delivery' && <span className="text-xs bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded-full font-semibold">Delivery</span>}
                      <BadgeRevision r={pedido.revision} />
                    </div>
                    <BadgeMesa p={pedido} /><BadgeTakeaway p={pedido} /><BadgeFiscal id={pedido.id} /><span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${ESTADO_BADGE[pedido.estado]}`}>{ESTADO_LABEL[pedido.estado]}</span>
                  </div>
                  <div className="mb-1 space-y-0.5">
                    {lineasResumen(pedido.pedido_items).slice(0, 3).map(({ it: item, n }, i) => (
                      <div key={i}>
                        <p className="text-neutral-600 text-xs font-medium truncate">{n}× {item.combo_ref || !item.nombre_producto_snap || item.nombre_producto_snap === item.nombre_presentacion_snap ? item.nombre_presentacion_snap : `${item.nombre_producto_snap} · ${item.nombre_presentacion_snap}`}</p>
                        {item.pedido_item_opciones.length > 0 && (
                          <p className="text-neutral-400 text-xs truncate">{item.pedido_item_opciones.map(o => `${o.emoji_snap ?? ''} ${o.nombre_snap}`).join(', ')}</p>
                        )}
                      </div>
                    ))}
                    {lineasResumen(pedido.pedido_items).length > 3 && <p className="text-neutral-300 text-xs">+{lineasResumen(pedido.pedido_items).length - 3} más</p>}
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-neutral-300 text-xs flex items-center gap-1.5">{tiempoRelativo(pedido.created_at)}{verTodas && pedido.sucursales?.nombre && <span className="text-neutral-400 font-semibold">· 📍 {pedido.sucursales.nombre}</span>}{pedido.colaborador_nombre && <span className="text-neutral-500 font-semibold">· {emojiCadete(pedido.colaborador_id)} {pedido.colaborador_nombre}</span>}</span>
                    <span className="text-neutral-600 text-xs font-bold">{formatPrecio(Number(pedido.total) - Number(pedido.descuento_cobro ?? 0))}</span>
                  </div>
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div ref={detalleRef} className="flex-1 overflow-y-auto p-6 bg-neutral-50">
            {!seleccionado ? (
              <div className="flex flex-col items-center justify-center h-full text-neutral-200">
                <ShoppingBag className="h-14 w-14 mb-3" />
                <p className="text-sm">Seleccioná un pedido</p>
              </div>
            ) : entregado ? (
              <div className="flex flex-col items-center justify-center h-full gap-4">
                <div className="w-20 h-20 rounded-full bg-green-100 flex items-center justify-center">
                  <CheckCircle className="h-10 w-10 text-green-600" />
                </div>
                <p className="text-xl font-black text-neutral-800">¡Entregado!</p>
                <p className="text-neutral-400 text-sm">Pedido #{seleccionado.numero_pedido} entregado</p>
              </div>
            ) : (
              <div className="max-w-lg mx-auto">
                <div className="flex items-start justify-between mb-5">
                  <div>
                    <h2 className="text-2xl font-black text-neutral-800">Pedido #{seleccionado.numero_pedido}</h2>
                    <p className="text-neutral-400 text-sm mt-0.5">{tiempoRelativo(seleccionado.created_at)} · {seleccionado.numero_mesa != null ? <span className="font-bold text-neutral-600">🪑 Mesa {seleccionado.numero_mesa}{seleccionado.nombre_cliente ? ` — ${seleccionado.nombre_cliente}` : ''}</span> : <>Código: <span className="font-mono font-bold text-neutral-600">{seleccionado.codigo_retiro}</span></>}</p>
                    {verTodas && seleccionado.sucursales?.nombre && <p className="text-neutral-400 text-xs mt-0.5">📍 {seleccionado.sucursales.nombre}</p>}
                  </div>
                  <BadgeMesa p={seleccionado} /><BadgeTakeaway p={seleccionado} /><BadgeFiscal id={seleccionado.id} /><span className={`px-3 py-1.5 rounded-xl text-sm font-bold ${ESTADO_BADGE[seleccionado.estado]}`}>{ESTADO_LABEL[seleccionado.estado]}</span>
                </div>

                {seleccionado.revision && (
                  <RevisionDuplicado key={`${seleccionado.id}-${seleccionado.revision.estado}`} revision={seleccionado.revision} pedidoId={seleccionado.id} numeroPedido={seleccionado.numero_pedido}
                    dispositivoId={dispositivo.id} operadorId={sesion.operador.id} onResuelto={() => cargarPedidosRef.current()} />
                )}

                <div className="bg-white rounded-2xl border border-neutral-100 overflow-hidden shadow-sm mb-4">
                  {(() => {
                    const esAccesorio = (it: PedidoItem) => it.nombre_producto_snap === 'Accesorios' || it.nombre_producto_snap === it.nombre_presentacion_snap
                    const todos = seleccionado.pedido_items.filter(it => !esAccesorio(it))
                    // PROMOS E1-D: hermanos de combo agrupados bajo la promo (render-only)
                    const normales = unificarSueltos(todos.filter(it => !it.combo_ref))
                    const combos = new Map<string, PedidoItem[]>()
                    todos.filter(it => it.combo_ref).forEach(it => { const a = combos.get(it.combo_ref!) ?? []; a.push(it); combos.set(it.combo_ref!, a) })
                    const accs = seleccionado.pedido_items.filter(esAccesorio)
                    const totalAccs = accs.reduce((s, it) => s + Number(it.precio_snap) * it.cantidad, 0)
                    return (<>
                      {[...combos.entries()].map(([ref, grupo]) => (
                        <div key={ref} className="p-4 border-b border-neutral-50">
                          <div className="flex justify-between items-start gap-4">
                            <p className="text-neutral-800 font-bold">🎁 {grupo[0].promo_nombre_snap ?? grupo[0].nombre_producto_snap}</p>
                            <p className="text-neutral-800 font-bold">{formatPrecio(grupo.reduce((s, it) => s + Number(it.precio_snap), 0))}</p>
                          </div>
                          <div className="mt-1 space-y-1.5">
                            {agruparComponentes(grupo).map(({ it, n }) => (
                              <div key={it.id}>
                                <p className="text-neutral-500 text-sm">• {n > 1 ? `${n}× ` : ''}{it.nombre_presentacion_snap}</p>
                                {it.pedido_item_opciones.length > 0 && (
                                  <div className="flex flex-wrap gap-1.5 mt-1 ml-3">
                                    {it.pedido_item_opciones.map((op, j) => (
                                      <span key={j} className="text-xs bg-neutral-100 text-neutral-600 px-2.5 py-1 rounded-full">{op.emoji_snap} {op.nombre_snap}</span>
                                    ))}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                      {normales.map((item, i) => (
                        <div key={item.id} className={`p-4 ${i < normales.length - 1 || accs.length > 0 ? 'border-b border-neutral-50' : ''}`}>
                          <div className="flex justify-between items-start gap-4">
                            <div className="flex-1">
                              <p className="text-neutral-800 font-bold">{item.cantidad > 1 ? `${item.cantidad}× ` : ''}{item.nombre_producto_snap}</p>
                              <p className="text-neutral-400 text-sm">{item.nombre_presentacion_snap}</p>
                              {item.pedido_item_opciones.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 mt-2">
                                  {item.pedido_item_opciones.map((op, j) => (
                                    <span key={j} className="text-xs bg-neutral-100 text-neutral-600 px-2.5 py-1 rounded-full">{op.emoji_snap} {op.nombre_snap}</span>
                                  ))}
                                </div>
                              )}
                            </div>
                            <p className="text-neutral-800 font-bold">{formatPrecio(Number(item.precio_snap) * item.cantidad)}</p>
                          </div>
                        </div>
                      ))}
                      {accs.length > 0 && (
                        <div className="p-4">
                          <div className="flex justify-between items-start gap-4">
                            <p className="text-neutral-800 font-bold">Accesorios</p>
                            <p className="text-neutral-800 font-bold">{formatPrecio(totalAccs)}</p>
                          </div>
                          <div className="mt-1 space-y-0.5">
                            {accs.map(item => (
                              <div key={item.id} className="flex justify-between items-center gap-4">
                                <p className="text-neutral-400 text-sm">{item.cantidad}× {item.nombre_presentacion_snap.replace(/^Toppings?\s+/i, '')}</p>
                                <p className="text-neutral-400 text-xs">{formatPrecio(Number(item.precio_snap) * item.cantidad)}</p>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </>)
                  })()}
                  {Number(seleccionado.costo_envio ?? 0) > 0 && (
                    <div className="px-4 py-2 border-t border-neutral-100 flex justify-between">
                      <span className="text-neutral-400 text-sm">{seleccionado.tipo_pedido === 'takeaway' ? '🥡 Servicio de retiro' : '🚚 Envío'}</span>
                      <span className="text-neutral-600 text-sm font-semibold">{formatPrecio(Number(seleccionado.costo_envio))}</span>
                    </div>
                  )}
                  <div className="px-4 py-3 bg-neutral-50 border-t border-neutral-100 flex justify-between">
                    <span className="text-neutral-500 font-medium">{Number(seleccionado.descuento_cobro ?? 0) > 0 ? 'Total cobrado' : 'Total'}</span>
                    <span className="text-neutral-900 font-black text-lg">{formatPrecio(Number(seleccionado.total) - Number(seleccionado.descuento_cobro ?? 0))}</span>
                  </div>
                  {Number(seleccionado.descuento_cobro ?? 0) > 0 && (
                  <div className="flex items-center justify-between mt-1">
                    <span className="text-green-600 text-xs font-semibold">💵 {seleccionado.descuento_cobro_detalle ?? 'Descuento'}</span>
                    <span className="text-green-600 font-bold">{formatPrecio(Number(seleccionado.total))} −{formatPrecio(Number(seleccionado.descuento_cobro))}</span>
                  </div>
                  )}
                </div>

                {seleccionado.notas && seleccionado.notas.startsWith('Comprobante:') ? (
                  <div className="mb-4 bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 flex items-center gap-3">
                    <span className="text-2xl">📲</span>
                    <div>
                      <p className="text-xs text-blue-400 font-semibold uppercase tracking-wide">Últimos dígitos comprobante</p>
                      <p className="text-blue-800 font-black text-2xl tracking-widest">{seleccionado.notas.replace('Comprobante: ...', '')}</p>
                    </div>
                  </div>
                ) : seleccionado.notas ? (
                  <div className="mb-4 bg-amber-50 border border-amber-100 rounded-xl px-4 py-3">
                    <p className="text-amber-700 text-sm">📝 {seleccionado.notas}</p>
                  </div>
                ) : null}
                {!seleccionado.revision && <button onClick={() => { marcarComanda(seleccionado.id); imprimirComanda(seleccionado.id) }}
                  className="w-full mb-3 py-2.5 flex items-center justify-center gap-2 border border-neutral-200 rounded-xl text-neutral-600 text-sm font-semibold hover:bg-neutral-50 transition-colors">
                  <Printer className="h-4 w-4" /> {seleccionado.estado === 'PENDING_PAYMENT' ? 'Imprimir comanda' : 'Reimprimir comanda'}
                </button>}
                {esBorrable(seleccionado) && (
                  <button onClick={() => eliminarPedido(seleccionado, false)} disabled={eliminando}
                    className="w-full mb-3 py-2 flex items-center justify-center gap-2 border border-red-200 text-red-500 rounded-xl text-sm font-semibold hover:bg-red-50 transition-colors disabled:opacity-50">
                    <Trash2 className="h-4 w-4" /> Eliminar pedido
                  </button>
                )}
                {(seleccionado.tipo_pedido === 'delivery' || seleccionado.tipo_pedido === 'takeaway') && seleccionado.datos_delivery && (
                  <div className="mb-4 bg-purple-50 border border-purple-100 rounded-xl px-4 py-3 space-y-1">
                    <p className="text-purple-700 text-sm font-bold mb-1">{seleccionado.tipo_pedido === 'takeaway' ? '🥡 Datos del cliente' : '🛵 Datos de entrega'}</p>
                    <p className="text-purple-600 text-sm"><span className="font-semibold">Nombre:</span> {seleccionado.datos_delivery.nombre}</p>
                    {seleccionado.datos_delivery.telefono && <p className="text-purple-600 text-sm"><span className="font-semibold">Tel:</span> {seleccionado.datos_delivery.telefono}</p>}
                    {seleccionado.tipo_pedido === 'delivery' && <p className="text-purple-600 text-sm"><span className="font-semibold">Dirección:</span> {seleccionado.datos_delivery.direccion}</p>}
                    {seleccionado.datos_delivery.entre_calles && <p className="text-purple-600 text-sm"><span className="font-semibold">Entre:</span> {seleccionado.datos_delivery.entre_calles}</p>}
                    {seleccionado.costo_envio ? <p className="text-purple-600 text-sm"><span className="font-semibold">Envío:</span> ${Number(seleccionado.costo_envio).toLocaleString('es-AR')}</p> : null}
                  </div>
                )}
                {seleccionado.tiene_captura && (
                  <ComprobanteCaptura key={seleccionado.id} dispositivoId={dispositivo.id} pedidoId={seleccionado.id} variante="tarjeta" />
                )}

                <div className="space-y-2">
                  {seleccionado.estado === 'PENDING_PAYMENT' && !seleccionado.revision && (<>
                    {seleccionado.metodo_pago && (
                      <div className="flex items-center gap-2 mb-2 px-1">
                        <span className="text-xs text-neutral-400">Cliente eligió:</span>
                        <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${seleccionado.metodo_pago === 'efectivo' ? 'bg-green-100 text-green-700' : 'bg-blue-100 text-blue-700'}`}>
                          {seleccionado.metodo_pago === 'efectivo' ? '💵 Efectivo' : seleccionado.metodo_pago === 'transferencia' ? '📲 Transferencia' : seleccionado.metodo_pago === 'debito' ? '💳 Débito' : seleccionado.metodo_pago === 'credito' ? '💳 Crédito' : '📱 Mercado Pago'}{cuentaDe(seleccionado) ? ` · ${cuentaDe(seleccionado)}` : ''}{horaRetiroDe(seleccionado) ? ` · 🕐 Retira ${horaRetiroDe(seleccionado)}` : ''}
                        </span>
                      </div>
                    )}
                    {bloqueCuit()}
                    {/* 9c: el server encadena PAID→PREPARING (transición central);
                        la comanda sale según el switch. MP tiene su botón propio:
                        el guard B decide. */}
                    {seleccionado.metodo_pago === 'mp' ? (
                      <button onClick={async () => {
                          if (!(await cambiarEstado(seleccionado.id, 'PAID', receptorActivo()))) return
                          if (comandaAutoRef.current) comandaAutomatica(seleccionado.id)
                          if (ticketAutoRef.current) { /* 9g: el watcher imprime (espera-CAE) */ } else imprimirTicket(seleccionado.id)
                        }} disabled={procesando || !receptorListo}
                        className="w-full py-4 bg-sky-600 hover:bg-sky-700 text-white rounded-2xl font-bold text-base transition-colors disabled:opacity-50 flex items-center justify-center gap-2 shadow-sm">
                        {procesando ? <Loader2 className="h-4 w-4 animate-spin" /> : '✓ Confirmar pago'}
                      </button>
                    ) : (<>
                    {/* JC 29/09: delivery en EFECTIVO no se "cobra" en caja — la
                        plata la trae el cadete de la puerta (pagado queda false;
                        la entrega del cadete lo marca). Aceptar solo habilita
                        la preparación. */}
                    <button onClick={async () => {
                        const cm = await medioAlCobrar(seleccionado, 'efectivo')
                        if (!cm.ok) return
                        const cobraCadete = seleccionado.tipo_pedido === 'delivery' && (cm.metodoReal ?? seleccionado.metodo_pago) === 'efectivo'
                        if (!(await cambiarEstado(seleccionado.id, 'PAID', receptorActivo(), cm.metodoReal))) return
                        if (comandaAutoRef.current) comandaAutomatica(seleccionado.id)
                        // JC 29/09: con cobro del cadete NO sale ticket al aceptar —
                        // acá no se cobró nada. Si la sucursal usa ticket automático,
                        // el watcher lo imprime cuando el pedido se PAGA (la entrega).
                        if (!cobraCadete) {
                          if (ticketAutoRef.current) { /* 9g: el watcher imprime (espera-CAE) */ } else imprimirTicket(seleccionado.id)
                        }
                      }} disabled={procesando || !receptorListo}
                      className="w-full py-4 bg-green-600 hover:bg-green-700 text-white rounded-2xl font-bold text-base transition-colors disabled:opacity-50 flex items-center justify-center gap-2 shadow-sm">
                      {procesando ? <Loader2 className="h-4 w-4 animate-spin" /> : (seleccionado.tipo_pedido === 'delivery' && seleccionado.metodo_pago === 'efectivo' ? '✓ Aceptar pedido — 💵 cobra el cadete' : '✓ Cobrar efectivo')}
                    </button>
                    <button onClick={async () => { const r = receptorActivo(); const cm = await medioAlCobrar(seleccionado, 'transferencia'); if (!cm.ok) return; if (!(await cambiarEstado(seleccionado.id, 'PAID', r, cm.metodoReal))) return; if (comandaAutoRef.current) comandaAutomatica(seleccionado.id); setModalComprobante(true) }} disabled={procesando || !receptorListo}
                      className="w-full py-4 bg-blue-600 hover:bg-blue-700 text-white rounded-2xl font-bold text-base transition-colors disabled:opacity-50 shadow-sm">
                      📱 Cobrar transferencia
                    </button>
                    </>)}
                  </>)}
                  {['PAID', 'PREPARING', 'READY', 'DELIVERED'].includes(seleccionado.estado) && medioCambiable(seleccionado.metodo_pago) && !seleccionado.revision && seleccionado.numero_mesa == null && (
                    <div className="flex items-center justify-between gap-2 mb-1 px-1">
                      <span className="text-xs text-neutral-500">Medio de pago: <b className="text-neutral-700">{nombreMedio(seleccionado.metodo_pago)}</b></span>
                      <button onClick={() => cambiarMedioPostCobro(seleccionado, seleccionado.metodo_pago === 'efectivo' ? 'transferencia' : 'efectivo')} disabled={procesando}
                        className="text-xs font-bold px-3 py-1.5 rounded-full bg-neutral-100 text-neutral-600 hover:bg-neutral-200 transition-colors disabled:opacity-50">
                        🔄 Cambiar a {seleccionado.metodo_pago === 'efectivo' ? '📲 Transferencia' : '💵 Efectivo'}
                      </button>
                    </div>
                  )}
                  {seleccionado.estado === 'PREPARING' && (
                    <button onClick={() => cambiarEstado(seleccionado.id, 'READY')} disabled={procesando}
                      className="w-full py-4 bg-green-600 hover:bg-green-700 text-white rounded-2xl font-bold text-base transition-colors disabled:opacity-50 flex items-center justify-center gap-2 shadow-sm">
                      {procesando ? <Loader2 className="h-4 w-4 animate-spin" /> : '✓ Marcar listo'}
                    </button>
                  )}
                  {seleccionado.estado === 'READY' && (
                    <button onClick={() => cambiarEstado(seleccionado.id, 'DELIVERED')} disabled={procesando}
                      className="w-full py-4 bg-neutral-800 hover:bg-neutral-700 text-white rounded-2xl font-bold text-base transition-colors disabled:opacity-50 flex items-center justify-center gap-2 shadow-sm">
                      {procesando ? <Loader2 className="h-4 w-4 animate-spin" /> : <><CheckCircle className="h-5 w-5" /> Entregado</>}
                    </button>
                  )}
                  {seleccionado.estado === 'DELIVERED' && (
                    <button onClick={() => { marcarTicket(seleccionado.id); imprimirTicket(seleccionado.id) }}
                      className="w-full py-4 border-2 border-neutral-200 text-neutral-600 hover:bg-neutral-50 rounded-2xl font-bold text-base transition-colors flex items-center justify-center gap-2">
                      🖨️ Reimprimir ticket
                    </button>
                  )}
                  {seleccionado.numero_mesa != null && seleccionado.pagado === false && seleccionado.mesa_cuenta_id && (
                    <button onClick={() => {
                      // Atajo: abre el cobro de la cuenta con SOLO este pedido tildado
                      setTab('mesas'); setFiltroEstado(null)
                      setCobroCuenta(seleccionado.mesa_cuenta_id!)
                      setSelPedidosCobro({ [seleccionado.id]: true })
                      setPagosCobro([{ metodo: 'efectivo', monto: '' }])
                      setErrorCobroMesa(null)
                      setSeleccionado(null)
                    }}
                      className="w-full py-4 bg-green-600 hover:bg-green-500 text-white rounded-2xl font-bold text-base transition-colors flex items-center justify-center gap-2 shadow-sm">
                      💰 Cobrar este pedido ({formatPrecio(Number(seleccionado.total))})
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    {/* Modal asignar cadete */}
    {modalAsignar && (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div className="absolute inset-0 bg-black/20 backdrop-blur-sm" onClick={() => setModalAsignar(false)} />
        <div className="relative bg-white rounded-2xl shadow-xl w-full max-w-sm p-6">
          <h3 className="font-bold text-neutral-900 text-lg mb-1">Asignar cadete</h3>
          <p className="text-neutral-400 text-sm mb-5">{pedidosSeleccionados.length} pedido{pedidosSeleccionados.length !== 1 ? 's' : ''} seleccionado{pedidosSeleccionados.length !== 1 ? 's' : ''}</p>
          <div className="space-y-2 mb-5">
            {colaboradores.map(c => (
              <button key={c.id} onClick={() => setColaboradorSeleccionado(c.id)}
                className={`w-full flex items-center gap-3 p-3 rounded-xl border-2 transition-all text-left ${colaboradorSeleccionado === c.id ? 'border-neutral-800 bg-neutral-50' : 'border-neutral-200'}`}>
                <span className="text-xl">{c.emoji_reparto ?? '🛵'}</span>
                <span className="font-semibold text-neutral-800">{c.nombre}</span>
              </button>
            ))}
            {colaboradores.length === 0 && <p className="text-neutral-400 text-sm text-center py-4">No hay cadetes activos. Cargalos en Admin → Operación → Colaboradores</p>}
          </div>
          <div className="space-y-2">
            <button onClick={asignarCadete} disabled={!colaboradorSeleccionado || asignando}
              className="w-full py-3 bg-neutral-800 text-white rounded-xl font-semibold text-sm disabled:opacity-50 flex items-center justify-center gap-2">
              {asignando ? <><Loader2 className="h-4 w-4 animate-spin" /> Asignando...</> : '🛵 Asignar e imprimir comanda'}
            </button>
            <button onClick={() => { setModalAsignar(false); setColaboradorSeleccionado('') }}
              className="w-full py-3 text-neutral-500 rounded-xl text-sm">Cancelar</button>
          </div>
        </div>
      </div>
    )}
    {/* ═══ REPARTO V1: modal mapa general de cadetes ═══ */}
    {modalMapa && (
      <MapaCadetes dispositivoId={dispositivo.id} onClose={() => setModalMapa(false)} />
    )}
    {/* Modal comprobante */}
    {modalComprobante && seleccionado && (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div className="absolute inset-0 bg-black/20 backdrop-blur-sm" onClick={() => setModalComprobante(false)} />
        <div className="relative bg-white rounded-2xl shadow-xl w-full max-w-sm p-6">
          <h3 className="font-bold text-neutral-900 text-lg mb-1">¿El cliente quiere comprobante?</h3>
          <p className="text-neutral-400 text-sm mb-5">Podés agregar el nombre del cliente al ticket.</p>
          <div className="space-y-3 mb-5">
            <label className="text-sm font-medium text-neutral-700">Nombre del cliente (opcional)</label>
            <input
              value={nombreCliente}
              onChange={e => setNombreCliente(e.target.value)}
              placeholder="Nombre y apellido"
              className="w-full px-4 py-3 rounded-xl border border-neutral-200 text-sm focus:outline-none focus:border-neutral-400"
              autoFocus
            />
          </div>
          <div className="space-y-2">
            <button
              onClick={async () => { marcarTicket(seleccionado.id); await imprimirTicket(seleccionado.id, nombreCliente); setModalComprobante(false); setNombreCliente('') }}
              disabled={generandoTicket}
              className="w-full py-3 bg-neutral-800 hover:bg-neutral-700 text-white rounded-xl font-semibold text-sm transition-colors flex items-center justify-center gap-2 disabled:opacity-50">
              {generandoTicket ? <><Loader2 className="h-4 w-4 animate-spin" /> Generando...</> : '🖨️ Generar ticket'}
            </button>
            <button
              onClick={() => { setModalComprobante(false); setNombreCliente('') }}
              className="w-full py-3 text-neutral-500 hover:text-neutral-700 rounded-xl text-sm transition-colors">
              No necesita comprobante → Preparación
            </button>
          </div>
        </div>
      </div>
    )}
      {modalArqueo && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setModalArqueo(false)}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-neutral-100">
              <h3 className="font-bold text-neutral-800">📦 Arqueo de stock — conteo físico</h3>
              <p className="text-xs text-neutral-400 mt-0.5">Contá lo que HAY en el local (sin mirar el sistema). Dejá vacío lo que no cuentes.</p>
            </div>
            <div className="px-5 py-3 border-b border-neutral-50">
              <select value={arqAlcance} onChange={e => { setArqAlcance(e.target.value); setArqFisico({}) }}
                className="w-full px-3 py-2 rounded-xl border border-neutral-200 text-sm font-semibold focus:outline-none">
                <option value="completo">📋 Arqueo completo (todo lo que controla stock)</option>
                {arqCats.map(c => <option key={c.id} value={c.id}>🏷️ Solo {c.nombre}</option>)}
              </select>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-2">
              {arqLista.length === 0 && <p className="text-sm text-neutral-400 text-center py-6">No hay productos con control de stock en este alcance.</p>}
              {arqLista.map(p => (
                <div key={p.id} className="flex items-center gap-3">
                  <span className="text-sm font-semibold text-neutral-700 flex-1 truncate">{p.nombre}</span>
                  <input type="number" min={0} step={1} value={arqFisico[p.id] ?? ''} placeholder="físico"
                    onChange={e => setArqFisico(f => ({ ...f, [p.id]: e.target.value }))}
                    className="w-28 px-3 py-2 rounded-xl border border-neutral-200 text-sm font-bold text-right focus:outline-none focus:border-neutral-400" />
                </div>
              ))}
              <input value={arqObs} onChange={e => setArqObs(e.target.value)} placeholder="📝 Observaciones (opcional)"
                className="w-full px-3 py-2.5 rounded-xl border border-neutral-200 text-sm focus:outline-none mt-2" />
              <p className="text-xs text-neutral-400">👤 Cuenta: <b className="text-neutral-600">{sesion?.operador?.nombre ?? '—'}</b> · el admin confirma antes de ajustar nada.</p>
            </div>
            <div className="px-5 py-4 border-t border-neutral-100 flex gap-2">
              <button onClick={() => setModalArqueo(false)} className="flex-1 py-3 rounded-xl border border-neutral-200 text-sm font-semibold text-neutral-600">Cancelar</button>
              <button onClick={guardarArqueo9b} disabled={arqGuardando || arqLista.every(p => (arqFisico[p.id] ?? '') === '')}
                className="flex-1 py-3 rounded-xl bg-neutral-800 text-white text-sm font-bold disabled:opacity-40 flex items-center justify-center gap-2">
                {arqGuardando ? <Loader2 className="h-4 w-4 animate-spin" /> : '📦 Guardar conteo'}
              </button>
            </div>
          </div>
        </div>
      )}
      {modalCierre && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setModalCierre(false)}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-neutral-100">
              <h3 className="font-bold text-neutral-800">🔒 Cierre de caja del turno</h3>
              <p className="text-xs text-neutral-400 mt-0.5">{cargandoCierre ? 'Calculando el período…' : desdeCorte ? `Corte: desde el último cierre (${new Date(desdeCorte).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Argentina/Buenos_Aires' })}) hasta ahora.` : 'Primer cierre: toma TODO lo acumulado desde el inicio.'}</p>
            </div>
            <div className="p-5 space-y-2.5">
              {METODOS_CIERRE.map(({ key, label }) => {
                const sist = totalSistema(key)
                const val = declarados[key] ?? ''
                const dif = val === '' ? null : (parseFloat(val) || 0) - sist
                return (
                  <div key={key} className="flex items-center gap-2.5">
                    <span className="text-sm font-semibold text-neutral-600 w-36">{label}</span>
                    <span className="text-xs text-neutral-400 w-20 text-right">${sist.toLocaleString('es-AR')}</span>
                    <input type="number" value={val} placeholder="contado"
                      onChange={e => setDeclarados(d => ({ ...d, [key]: e.target.value }))}
                      className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-neutral-200 text-sm font-bold focus:outline-none focus:border-neutral-400" />
                    {dif !== null && <span className={`text-xs font-bold w-20 text-right ${dif === 0 ? 'text-green-600' : dif > 0 ? 'text-blue-600' : 'text-red-500'}`}>{dif >= 0 ? '+' : ''}${Math.abs(dif) >= 0 ? dif.toLocaleString('es-AR') : ''}</span>}
                  </div>
                )
              })}
              <button onClick={() => setConteoAbierto(v => !v)} className="text-xs font-semibold text-blue-600 hover:text-blue-800">
                {conteoAbierto ? '▾ Ocultar conteo de billetes' : '▸ Contar billetes (suma sola al efectivo)'}
              </button>
              {conteoAbierto && (
                <div className="grid grid-cols-2 gap-2 bg-neutral-50 rounded-xl p-3">
                  {BILLETES.map(b => (
                    <div key={b} className="flex items-center gap-2">
                      <span className="text-xs font-bold text-neutral-500 w-16 text-right">${b.toLocaleString('es-AR')}</span>
                      <span className="text-neutral-300 text-xs">×</span>
                      <input type="number" min={0} value={conteo[b] ?? ''} placeholder="0"
                        onChange={e => { const c = { ...conteo, [b]: e.target.value }; setConteo(c)
                          const tot = BILLETES.reduce((a, x) => a + x * (parseInt(c[x] ?? '') || 0), 0)
                          setDeclarados(d => ({ ...d, efectivo: String(tot) })) }}
                        className="w-full px-2 py-1.5 rounded-lg border border-neutral-200 text-sm font-bold focus:outline-none" />
                    </div>
                  ))}
                  <div className="col-span-2 text-right text-sm font-black text-neutral-800 pt-1">= ${totalConteo.toLocaleString('es-AR')}</div>
                </div>
              )}
              <p className="text-xs text-neutral-400">👤 Cierra: <span className="font-bold text-neutral-600">{sesion?.operador?.nombre ?? '—'}</span> (operador de la sesión)</p>
              <input value={obsCierre} onChange={e => setObsCierre(e.target.value)} placeholder="📝 Observaciones del turno (opcional)"
                className="w-full px-3 py-2.5 rounded-xl border border-neutral-200 text-sm focus:outline-none focus:border-neutral-400" />
            </div>
            <div className="px-5 py-4 border-t border-neutral-100 flex gap-2">
              <button onClick={() => setModalCierre(false)} className="flex-1 py-3 rounded-xl border border-neutral-200 text-sm font-semibold text-neutral-600">Cancelar</button>
              <button onClick={guardarCierre} disabled={guardandoCierre || Object.values(declarados).every(v => (v ?? '') === '')}
                className="flex-1 py-3 rounded-xl bg-neutral-800 text-white text-sm font-bold disabled:opacity-40 flex items-center justify-center gap-2">
                {guardandoCierre ? <Loader2 className="h-4 w-4 animate-spin" /> : '🔒 Cerrar caja'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ═══ REPARTO V1 — MAPA GENERAL DE CADETES (solo caja/operación, F3-F4) ═══
// Posiciones frescas (<10 min) vía consulta validada por dispositivo.
function MapaCadetes({ dispositivoId, onClose }: { dispositivoId: string; onClose: () => void }) {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const divRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<any>(null)
  const marcasRef = useRef<Record<string, any>>({})
  const [vacio, setVacio] = useState(false)
  useEffect(() => {
    let vivo = true
    let intervalo: ReturnType<typeof setInterval> | null = null
    import('@/components/reparto/leaflet').then(({ cargarLeaflet, iconoEmoji, OSM_TILES, OSM_ATTR }) => {
      cargarLeaflet().then(L => {
        if (!vivo || !divRef.current) return
        const map = L.map(divRef.current, { zoomControl: true }).setView([-35.66, -63.75], 13)
        L.tileLayer(OSM_TILES, { attribution: OSM_ATTR, maxZoom: 19 }).addTo(map)
        mapRef.current = map
        const traer = async () => {
          try {
            const res = await fetch('/api/operacion/consulta', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ dispositivo_id: dispositivoId, accion: 'posiciones_cadetes' }),
            })
            const d = await res.json()
            if (!vivo) return
            const pos: { nombre: string; emoji?: string; lat: number; lng: number }[] = d.posiciones ?? []
            setVacio(pos.length === 0)
            const vistos = new Set<string>()
            pos.forEach(p => {
              vistos.add(p.nombre)
              if (marcasRef.current[p.nombre]) marcasRef.current[p.nombre].setLatLng([p.lat, p.lng])
              else marcasRef.current[p.nombre] = L.marker([p.lat, p.lng], { icon: iconoEmoji(L, p.emoji ?? '🛵', 34) })
                .addTo(map).bindTooltip(p.nombre, { permanent: true, direction: 'top', offset: [0, -18] })
            })
            Object.keys(marcasRef.current).forEach(n => { if (!vistos.has(n)) { map.removeLayer(marcasRef.current[n]); delete marcasRef.current[n] } })
            const puntos = pos.map(p => [p.lat, p.lng])
            if (puntos.length > 0) map.fitBounds(L.latLngBounds(puntos as any), { padding: [50, 50], maxZoom: 16 })
          } catch { /* siguiente */ }
        }
        traer()
        intervalo = setInterval(traer, 10000)
      }).catch(() => setVacio(true))
    })
    return () => { vivo = false; if (intervalo) clearInterval(intervalo); if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; marcasRef.current = {} } }
  }, [dispositivoId])
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/20 backdrop-blur-sm" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-xl w-full max-w-2xl overflow-hidden">
        <div className="px-5 py-3 border-b border-neutral-100 flex items-center justify-between">
          <h3 className="font-bold text-neutral-900">🗺️ Cadetes en reparto</h3>
          <button onClick={onClose} className="text-neutral-400 text-sm font-semibold px-2 py-1">Cerrar</button>
        </div>
        <div ref={divRef} style={{ height: 420, width: '100%' }} />
        {vacio && <p className="text-sm text-neutral-400 text-center py-3">Ningún cadete compartiendo ubicación ahora.</p>}
      </div>
    </div>
  )
}

