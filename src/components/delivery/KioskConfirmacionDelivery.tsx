'use client'

import { useEffect, useState, useRef } from 'react'
import type { PedidoRetorno } from '@/lib/useRetornoMp'

import { Loader2, CheckCircle, Copy, Check, Truck, Upload, X, ArrowLeft } from 'lucide-react'
import { armarFilas } from '@/lib/agruparCarrito'
import AdvertenciaPedidoRepetido from '@/components/pedidos/AdvertenciaPedidoRepetido'
import { operacionPara, firmaDelivery, type OperacionActual } from '@/lib/pedidos/operacion-cliente'
import { ACCEPT_SELECTOR_COMPROBANTE, validarCapturaCliente } from '@/lib/comprobante-cliente'
import { esPdf, pdfAImagen, MENSAJE_PDF_ILEGIBLE } from '@/lib/pdf-a-imagen'
import type { EmpresaConfig, DispositivoKiosk, ItemCarrito } from '@/app/[empresa]/delivery/[sucursal]/page'

interface Props {
  canal?: 'delivery' | 'takeaway'
  pagosIniciales?: PagosSucursal | null
  mpPermitido?: boolean
  horarioTexto?: string
  slotsRetiro?: { iso: string; label: string }[]
  direccionRetiro?: string | null
  config: EmpresaConfig; dispositivo: DispositivoKiosk; carrito: ItemCarrito[]
  costoEnvio: number; envioAlCadete?: boolean; pedidoCreado: PedidoRetorno | null
  onPedidoCreado: (numero: number, codigo: string) => void
  onNuevoPedido: () => void; onVolver: () => void
  // 9d: el server rechazó por precios (409 del ciclo C) → el padre re-precia
  // el carrito contra el catálogo fresco y devuelve al cliente a revisarlo.
  onPreciosDesactualizados?: () => void
}
interface DatosDelivery { nombre: string; telefono: string; direccion: string; entre_calles: string }
interface PagosSucursal { acepta_efectivo: boolean; acepta_transferencia: boolean; acepta_mp: boolean; cbu_transferencia: string | null; titular_transferencia?: string | null }

function formatPrecio(n: number) { return `$${Number(n).toLocaleString('es-AR')}` }

function Header({ onBack, title }: { onBack?: () => void; title: string }) {
  return (
    <div className="sticky top-0 z-10 bg-white border-b border-neutral-100 px-4 py-3 flex items-center gap-2">
      {onBack && <button onClick={onBack} className="p-2 -ml-2 text-neutral-400 active:bg-neutral-100 rounded-xl"><ArrowLeft className="h-5 w-5" /></button>}
      <h1 className="font-bold text-lg text-neutral-800">{title}</h1>
    </div>
  )
}

function ResumenTotal({ subtotal, costoEnvio, envioAlCadete = false, total, config, esTakeaway = false }: { subtotal: number; costoEnvio: number; envioAlCadete?: boolean; total: number; config: EmpresaConfig; esTakeaway?: boolean }) {
  return (
    <div className="bg-white rounded-2xl border border-neutral-100 p-4 mb-4">
      <div className="flex justify-between text-sm mb-1.5">
        <span className="text-neutral-400">Subtotal</span>
        <span className="font-medium text-neutral-600">{formatPrecio(subtotal)}</span>
      </div>
      <div className="flex justify-between text-sm mb-2.5">
        {(!esTakeaway || costoEnvio > 0) && <><span className="text-neutral-400 flex items-center gap-1">{esTakeaway ? <>🥡 Servicio de retiro</> : <><Truck className="h-3.5 w-3.5" /> Envío</>}</span>
        <span className="font-medium text-neutral-600">{!esTakeaway && costoEnvio === 0 ? (envioAlCadete ? <span className="text-amber-600 text-xs font-bold">Se abona al cadete 🛵</span> : <span className="text-emerald-600 text-xs font-bold">Incluido</span>) : formatPrecio(costoEnvio)}</span></>}
      </div>
      <div className="flex justify-between border-t border-neutral-100 pt-2.5">
        <span className="font-bold text-neutral-800">Total</span>
        <span className="font-black text-xl" style={{ color: config.primary_color }}>{formatPrecio(total)}</span>
      </div>
    </div>
  )
}

// ══ LIBRETA DE DIRECCIONES (JC 28/11) ══
// Memoria del CELULAR del cliente (localStorage, por empresa): nombre, teléfono y hasta 3 direcciones.
// Nunca viaja a la base ni se comparte: vive solo en este navegador y el cliente la puede borrar.
const MAX_DIRECCIONES = 3
interface DirGuardada { direccion: string; entre_calles: string }
interface Libreta { nombre: string; telefono: string; direcciones: DirGuardada[] }
const claveLibreta = (empresaId: string) => `coneos_libreta_${empresaId}`
const normDir = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')
function leerLibreta(empresaId: string): Libreta {
  const vacia: Libreta = { nombre: '', telefono: '', direcciones: [] }
  try {
    const raw = JSON.parse(localStorage.getItem(claveLibreta(empresaId)) ?? 'null')
    if (!raw || typeof raw !== 'object') return vacia
    const dirs: DirGuardada[] = Array.isArray(raw.direcciones)
      ? raw.direcciones
          .filter((d: unknown): d is DirGuardada => !!d && typeof (d as DirGuardada).direccion === 'string' && !!(d as DirGuardada).direccion.trim())
          .map((d: DirGuardada) => ({ direccion: d.direccion.slice(0, 160), entre_calles: typeof d.entre_calles === 'string' ? d.entre_calles.slice(0, 160) : '' }))
          .slice(0, MAX_DIRECCIONES)
      : []
    return { nombre: typeof raw.nombre === 'string' ? raw.nombre.slice(0, 120) : '', telefono: typeof raw.telefono === 'string' ? raw.telefono.slice(0, 40) : '', direcciones: dirs }
  } catch { return vacia }
}
function guardarLibreta(empresaId: string, l: Libreta) {
  try {
    if (!l.nombre && !l.telefono && l.direcciones.length === 0) localStorage.removeItem(claveLibreta(empresaId))
    else localStorage.setItem(claveLibreta(empresaId), JSON.stringify(l))
  } catch {}
}
/** Suma la dirección usada al frente (si ya estaba, la sube y actualiza las calles); tope MAX_DIRECCIONES. */
function recordarDatos(prev: Libreta, d: DatosDelivery, conDireccion: boolean): Libreta {
  let direcciones = prev.direcciones
  if (conDireccion && d.direccion.trim()) {
    const nueva: DirGuardada = { direccion: d.direccion.trim(), entre_calles: d.entre_calles.trim() }
    direcciones = [nueva, ...prev.direcciones.filter(x => normDir(x.direccion) !== normDir(nueva.direccion))].slice(0, MAX_DIRECCIONES)
  }
  return { nombre: d.nombre.trim() || prev.nombre, telefono: d.telefono.trim() || prev.telefono, direcciones }
}

export default function KioskConfirmacionDelivery({ config, dispositivo, carrito, costoEnvio, envioAlCadete = false, pedidoCreado, onPedidoCreado, onNuevoPedido, onVolver, canal = 'delivery', mpPermitido = true, horarioTexto, pagosIniciales = null, slotsRetiro = [] , direccionRetiro = null, onPreciosDesactualizados }: Props) {
  const esTakeaway = canal === 'takeaway'
  // V1.5: hora de retiro elegida. null = ⚡ Lo antes posible (default histórico)
  const [horaRetiro, setHoraRetiro] = useState<string | null>(null)
  // Hora CONFIRMADA por el server (viaja en la respuesta solo si quedó guardada)
  const [horaConfirmada, setHoraConfirmada] = useState<string | null>(null)
  const subtotal = carrito.reduce((acc, i) => acc + i.precio * i.cantidad, 0)
  const total = subtotal + costoEnvio // espejo: TA recibe su costo de servicio (0 = inercia)
  // Retorno MP: el comprobante manda con lo que dice la BASE (el carrito del celu ya no existe)
  const totalFinal = pedidoCreado?.total != null ? Number(pedidoCreado.total) : total

  // Retorno de MP verificado (la page manda pedidoCreado): directo al comprobante.
  const [paso, setPaso] = useState<'datos' | 'pago' | 'transferencia' | 'exito'>(pedidoCreado ? 'exito' : 'datos')
  const [benefPesosPorPunto, setBenefPesosPorPunto] = useState<number | null>(null)
  useEffect(() => {
    fetch(`/api/beneficios?empresa_id=${dispositivo.empresa_id}`)
      .then(r => r.json()).then(d => { if (d.activo) setBenefPesosPorPunto(Number(d.pesos_por_punto ?? 1000)) }).catch(() => {})
  }, [dispositivo])
  // Datos de entrega con memoria de sesión (JC 19/09): si el re-precio o un
  // "volver" desmonta este paso, lo escrito NO se pierde — al volver a entrar
  // el form renace lleno. Se limpia al confirmar el pedido (éxito) y muere
  // solo al cerrar la pestaña (sessionStorage): no filtra datos entre clientes
  // distintos en un mismo dispositivo más allá de la sesión.
  // Libreta del celular (nombre, teléfono y hasta 3 direcciones): se lee una sola vez al montar. Con retorno de MP (pedidoCreado) no se usa.
  const [libreta, setLibreta] = useState<Libreta>(() => pedidoCreado ? { nombre: '', telefono: '', direcciones: [] } : leerLibreta(dispositivo.empresa_id))
  const [datos, setDatos] = useState<DatosDelivery>(() => {
    try {
      const g = sessionStorage.getItem('delivery-datos')
      if (g) return { nombre: '', telefono: '', direccion: '', entre_calles: '', ...JSON.parse(g) }
    } catch {}
    // Sin lo escrito en esta sesión: arranca con lo recordado (la dirección más reciente; el cliente puede elegir otra o escribir una nueva)
    const l = libreta
    return { nombre: l.nombre, telefono: l.telefono, direccion: esTakeaway ? '' : (l.direcciones[0]?.direccion ?? ''), entre_calles: esTakeaway ? '' : (l.direcciones[0]?.entre_calles ?? '') }
  })
  useEffect(() => {
    try { sessionStorage.setItem('delivery-datos', JSON.stringify(datos)) } catch {}
  }, [datos])
  useEffect(() => {
    // Pedido confirmado → los datos cumplieron su ciclo: se limpian
    if (paso === 'exito') { try { sessionStorage.removeItem('delivery-datos') } catch {} }
  }, [paso])
  function usarDireccion(d: DirGuardada) { setDatos(prev => ({ ...prev, direccion: d.direccion, entre_calles: d.entre_calles })); setErroresCampos(prev => ({ ...prev, direccion: undefined, entre_calles: undefined })) }
  function quitarDireccion(d: DirGuardada) {
    const nueva = { ...libreta, direcciones: libreta.direcciones.filter(x => normDir(x.direccion) !== normDir(d.direccion)) }
    setLibreta(nueva); guardarLibreta(dispositivo.empresa_id, nueva)
  }
  function olvidarTodo() {
    guardarLibreta(dispositivo.empresa_id, { nombre: '', telefono: '', direcciones: [] })
    setLibreta({ nombre: '', telefono: '', direcciones: [] })
    setDatos({ nombre: '', telefono: '', direccion: '', entre_calles: '' })
  }
  const [erroresCampos, setErroresCampos] = useState<Partial<DatosDelivery>>({})
  const [errorPedido, setErrorPedido] = useState<string | null>(null)
  // FASE 4: la disponibilidad de MP la decide el SERVER (resolver del canal
  // en /api/kiosk/pagos?canal=DELIVERY o en el contexto de takeaway) — acá ya
  // no se consulta /api/mp/estado ni se combina nada client-side.
  useEffect(() => {
    if (pagosIniciales) { setPagosSucursal(pagosIniciales); return }
  }, [pagosIniciales])
  const [metodoPago, setMetodoPago] = useState('efectivo')
  const [pagosSucursal, setPagosSucursal] = useState<PagosSucursal | null>(null)
  // F-C (matriz): el método seleccionado debe ser uno DISPONIBLE. Si el actual
  // quedó afuera (ej: efectivo apagado por llave del canal), se selecciona el
  // primero disponible — con un solo medio, queda elegido por defecto.
  useEffect(() => {
    if (!pagosSucursal) return
    const ids: string[] = []
    if (pagosSucursal.acepta_efectivo) ids.push('efectivo')
    if (pagosSucursal.acepta_transferencia) ids.push('transferencia')
    if (mpPermitido && pagosSucursal.acepta_mp) ids.push('mp')
    if (ids.length > 0 && !ids.includes(metodoPago)) setMetodoPago(ids[0])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pagosSucursal, mpPermitido])
  const [creando, setCreando] = useState(false)
  const [pedidoId, setPedidoId] = useState<string | null>(null)
  const [pedidoNum, setPedidoNum] = useState<number | null>(null)
  const [codigoRetiro, setCodigoRetiro] = useState<string>('')
  const pedidoRef = useRef<{ id: string; numero: number; codigo: string } | null>(null)
  // Anti-duplicado (01/11): el server avisa si ya hay un pedido igual en marcha
  // (409 + duplicado) o devuelve el pendiente que ya existía (reutilizado).
  // GO CTO 8/11: un id de operación por intento (reintentos técnicos = mismo pedido) y confirmación validada en el servidor.
  const operacionRef = useRef<OperacionActual | null>(null)
  const confirmarRef = useRef(false)
  const confirmarOtroRef = useRef(false)   // excepción explícita "Es otro pedido, continuar" (solo nivel 2 del bloqueo, CTO 13/11)
  // Aviso de posible duplicado (CTO 13/11 + D1 del 14/11): el teléfono ya tiene un pedido en curso; se puede continuar con la excepción explícita
  const [bloqueo, setBloqueo] = useState<{ id: string | null; numero_pedido: number | null } | null>(null)
  const [duplicado, setDuplicado] = useState<{ id: string | null; numero_pedido: number | null; estado: string | null } | null>(null)
  const [reutilizado, setReutilizado] = useState(false)
  const [copiado, setCopiado] = useState(false)
  const [captura, setCaptura] = useState<File | null>(null)
  const [capturaPreview, setCapturaPreview] = useState<string | null>(null)
  const [errorCaptura, setErrorCaptura] = useState<string | null>(null)   // archivo rechazado en el navegador (p. ej. un PDF)
  const [subiendoCaptura, setSubiendoCaptura] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [leyendoPdf, setLeyendoPdf] = useState(false)
  const eleccionRef = useRef(0)   // si el cliente elige otro archivo mientras se convierte un PDF, gana el último
  // Retorno MP: nombre/dirección/tel y hora vienen del pedido guardado (el celu los perdió en la app de MP)
  useEffect(() => {
    if (!pedidoCreado) return
    if (pedidoCreado.nombre || pedidoCreado.direccion || pedidoCreado.telefono) {
      setDatos(prev => ({
        nombre: prev.nombre || pedidoCreado.nombre || '',
        direccion: prev.direccion || pedidoCreado.direccion || '',
        entre_calles: prev.entre_calles || pedidoCreado.entreCalles || '',
        telefono: prev.telefono || pedidoCreado.telefono || '',
      }))
    }
    if (pedidoCreado.horaRetiro) setHoraConfirmada(pedidoCreado.horaRetiro)
  }, [pedidoCreado])
  // Método real del pedido (el selector nace en 'efectivo' y mentía "pagás en el mostrador" tras pagar con MP)
  const metodoFinal = pedidoCreado?.metodo ?? metodoPago

  useEffect(() => {
    if (pagosIniciales) return
    // F-C: el canal se declara — TAKEAWAY recibe sus medios resueltos por canal
    fetch(`/api/kiosk/pagos?sucursal_id=${dispositivo.sucursal_id}&canal=${esTakeaway ? 'TAKEAWAY' : 'DELIVERY'}`)
      .then(r => r.json()).then(data => { setPagosSucursal(data) })
  }, [dispositivo, pagosIniciales])

  async function handleCaptura(elegido: File) {
    const turno = ++eleccionRef.current
    let file = elegido
    setLeyendoPdf(false)
    // Un PDF se convierte a imagen en el celular; lo que se sube es siempre una imagen y el servidor la vuelve a validar.
    if (await esPdf(elegido)) {
      setCaptura(null); setCapturaPreview(null); setErrorCaptura(null); setLeyendoPdf(true)
      try { file = await pdfAImagen(elegido) }
      catch (e) {
        console.error('[comprobante] pdf', e)
        if (turno === eleccionRef.current) { setLeyendoPdf(false); setErrorCaptura(MENSAJE_PDF_ILEGIBLE) }
        return
      }
      if (turno !== eleccionRef.current) return
      setLeyendoPdf(false)
    }
    const v = await validarCapturaCliente(file)
    if (turno !== eleccionRef.current) return
    if (v.ok === false) { setCaptura(null); setCapturaPreview(null); setErrorCaptura(v.mensaje); return }
    setErrorCaptura(null)
    setCaptura(file)
    const reader = new FileReader()
    reader.onload = e => setCapturaPreview(e.target?.result as string)
    reader.readAsDataURL(file)
  }

  async function subirCaptura(pid: string): Promise<string | null> {
    if (!captura) return null
    setSubiendoCaptura(true)
    const form = new FormData()
    form.append('pedido_id', pid)
    // Algunos celulares entregan el archivo sin extensión (ej. "image"): el servidor exige una reconocida, así que se completa acá.
    const extOk = /\.(jpe?g|jfif|png|webp|heic|heif)$/i.test(captura.name)
    const extPorTipo = captura.type === 'image/png' ? 'png' : captura.type === 'image/webp' ? 'webp' : 'jpg'
    form.append('archivo', captura, extOk ? captura.name : `${captura.name.replace(/\.[^.]*$/, '') || 'comprobante'}.${extPorTipo}`)
    const res = await fetch('/api/pedidos/comprobante', { method: 'POST', body: form })
    const data = await res.json().catch(() => null)
    setSubiendoCaptura(false)
    if (!res.ok || !data?.ok) { console.error('[comprobante]', data?.error ?? res.status); return null }
    return 'ok'   // el servidor guarda la ruta en el pedido; no devuelve URL
  }

  async function crearPedido(metodo: string) {
    setCreando(true)
    const items = carrito.map(item => ({
      presentacion_id: item.presentacion_id,
      nombre_producto_snap: item.nombre_producto,
      nombre_presentacion_snap: item.nombre_presentacion,
      precio_snap: item.precio, cantidad: item.cantidad,
      // PROMOS V1 (E1-C): identidad del combo — el server reprorratea y el RPC valida el grupo
      promo_id: item.promo_id ?? null, combo_ref: item.combo_ref ?? null, promo_slot_id: item.promo_slot_id ?? null,
      opciones: item.opciones.map(op => ({ opcion_id: op.opcion_id, nombre_snap: op.nombre, emoji_snap: op.emoji, color_snap: op.color })),
    }))
    // La firma abarca TODO lo que el servidor recibe de la compra (ver firmaDelivery): si algo cambia, la operación es OTRA.
    operacionRef.current = operacionPara(operacionRef.current, firmaDelivery({ items, canal, metodo, horaRetiro, costoEnvio, datos, esTakeaway, dispositivo: esTakeaway ? null : dispositivo.id }))
    const res = await fetch('/api/pedidos', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operacion_id: operacionRef.current.id, ...(confirmarRef.current ? { confirmar_advertencia: true } : {}), ...(confirmarOtroRef.current ? { confirmar_otro_pedido: true } : {}), empresa_id: dispositivo.empresa_id, sucursal_id: dispositivo.sucursal_id, dispositivo_id: esTakeaway ? null : dispositivo.id, items, metodo_pago: metodo, origen: esTakeaway ? 'TAKEAWAY' : 'DELIVERY', visitante_id: (() => { try { return localStorage.getItem('coneos_visitante_id') } catch { return null } })(), tipo_pedido: canal, costo_envio: costoEnvio, /* espejo: TA manda su costo de servicio por el mismo campo que el server ya persiste */ datos_delivery: datos, ...(horaRetiro ? { hora_retiro: horaRetiro } : {}) /* programado: ambos canales; el server exige la llave en delivery */ }),
    })
    const data = await res.json().catch(() => null)
    setCreando(false)
    confirmarRef.current = false
    confirmarOtroRef.current = false
    if (!res.ok || !data?.pedido) {
      // Ya hay un pedido igual cobrado/en marcha: el cliente decide (ver pedido / pedir otro igual)
      if (res.status === 409 && data?.duplicado) { setDuplicado(data.duplicado); return null }
      // Aviso de posible duplicado (D1): idéntico o distinto, el cliente puede continuar con "Es otro pedido" (queda en revisión en Caja)
      if (res.status === 409 && data?.bloqueo?.tipo === 'ACTIVO') {
        setBloqueo({ id: data.bloqueo.id ?? null, numero_pedido: data.bloqueo.numero_pedido ?? null }); return null
      }
      // 9d: precio desactualizado (mensaje humano del ciclo C) → no es un error
      // del cliente: el catálogo cambió. El padre re-precia y volvemos al carrito.
      if (res.status === 409 && String(data?.error ?? '').toLowerCase().includes('precio') && onPreciosDesactualizados) {
        onPreciosDesactualizados()
        return null
      }
      setErrorPedido(data?.error ?? 'No pudimos crear tu pedido. Probá de nuevo.')
      return null
    }
    setErrorPedido(null)
    operacionRef.current = null
    setReutilizado(!!data.reutilizado)
    setPedidoId(data.pedido.id)
    setPedidoNum(data.pedido.numero_pedido)
    setHoraConfirmada((data.pedido as { hora_retiro?: string | null }).hora_retiro ?? null)
    setCodigoRetiro(data.pedido.codigo_retiro)
    pedidoRef.current = { id: data.pedido.id, numero: data.pedido.numero_pedido, codigo: data.pedido.codigo_retiro }
    // REPARTO V1 (patrón coneos_mp_pedido): recordar el último pedido en el
    // celu para ofrecer el seguimiento al volver a entrar a la app
    try {
      const slugEmp = window.location.pathname.split('/').filter(Boolean)[0]
      localStorage.setItem('coneos_ultimo_pedido', JSON.stringify({ slug: slugEmp, numero: data.pedido.numero_pedido, id: data.pedido.id, tipo: canal, ts: Date.now() }))
    } catch {}
    // Libreta del celular: recordar nombre, teléfono y esta dirección para el próximo pedido
    try { guardarLibreta(dispositivo.empresa_id, recordarDatos(leerLibreta(dispositivo.empresa_id), datos, !esTakeaway)) } catch {}
    return data.pedido
  }

  function confirmarDatos() {
    const errs: Partial<DatosDelivery> = {}
    if (!datos.nombre.trim()) errs.nombre = 'Ingresá tu nombre'
    if (!datos.telefono.trim()) errs.telefono = 'Ingresá tu teléfono'
    if (!esTakeaway) {
      if (!datos.direccion.trim()) errs.direccion = 'Ingresá tu dirección'
      if (!datos.entre_calles.trim()) errs.entre_calles = 'Ingresá las calles de referencia'
    }
    setErroresCampos(errs)
    if (Object.keys(errs).length > 0) return
    setPaso('pago')
  }

  // F-C (orden CTO): TA en modo prepago = el canal no acepta efectivo. En ese
  // modo la transferencia exige comprobante ANTES de crear el pedido — "sin
  // captura → no crear". La captura NO equivale a pago acreditado: el pedido
  // nace PENDING_PAYMENT igual (semántica prepago-declarado).
  // DELIVERY (Luci / JC 11/12): la transferencia SIEMPRE exige el comprobante antes de crear el pedido (Caja no ve pedidos sin comprobante).
  const prepagoTA = !esTakeaway || (pagosSucursal !== null && !pagosSucursal.acepta_efectivo)
  const intentosSubida = useRef(0)

  async function confirmarPago() {
    setErrorPedido(null)
    if (metodoPago === 'transferencia' && prepagoTA && !pedidoRef.current) { setPaso('transferencia'); return }
    const pedido = await crearPedido(metodoPago)
    if (!pedido) return
    if (metodoPago === 'transferencia') { setPaso('transferencia') }
    else if (metodoPago === 'mp') {
      // Crear preferencia y redirigir al checkout de MP
      setCreando(true)
      const res = await fetch('/api/mp/preferencia', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pedido_id: pedido.id }),
      })
      const data = await res.json()
      setCreando(false)
      // Canje de puntos elegido en el carrito: descontar server-side y limpiar
      try {
        const raw = sessionStorage.getItem('coneos_canje')
        if (raw && data?.pedido?.id) {
          const cj = JSON.parse(raw)
          if (cj?.telefono && Array.isArray(cj.opciones) && cj.opciones.length > 0) {
            await fetch('/api/beneficios', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pedido_id: data.pedido.id, telefono: cj.telefono, opcion_ids: cj.opciones }) })
          }
          sessionStorage.removeItem('coneos_canje')
        }
      } catch {}

      if (res.ok && data.init_point) {
        // Guardar pendiente para que la page lo retome al volver del checkout de MP
        try { localStorage.setItem('coneos_mp_pedido', JSON.stringify({ id: pedido.id, ts: Date.now(), tipo: canal })) } catch {}
        window.location.href = data.init_point
      } else {
        // Fallback: mostrar éxito igual, la caja cobra manual
        onPedidoCreado(pedido.numero_pedido, pedido.codigo_retiro)
        setPaso('exito')
      }
    }
    else { onPedidoCreado(pedido.numero_pedido, pedido.codigo_retiro); setPaso('exito') }
  }

  async function confirmarTransferencia() {
    let p = pedidoRef.current
    if (!p) {
      // F-C prepago: el pedido se crea RECIÉN acá, con el comprobante en mano
      if (prepagoTA && !captura) { setErrorPedido('Subí el comprobante de tu transferencia para confirmar el pedido.'); return }
      setErrorPedido(null)
      const creado = await crearPedido('transferencia')
      if (!creado) return
      p = pedidoRef.current
      if (!p) return
    }
    if (captura) {
      const ok = await subirCaptura(p.id) // la API sube y guarda la URL en el pedido
      // Con comprobante obligatorio, si la subida falla NO se da el pedido por confirmado: se reintenta (hasta 2 veces; después sigue, como antes)
      intentosSubida.current += 1
      if (!ok && prepagoTA && intentosSubida.current < 2) { setErrorPedido('No pudimos subir tu comprobante. Tocá "Ya realicé la transferencia" para reintentar.'); return }
    }
    onPedidoCreado(p.numero, p.codigo)
    setPaso('exito')
  }

  // ── Advertencia de pedido repetido (GO CTO 8/11) ──
  const modalDuplicado = duplicado ? (
    <AdvertenciaPedidoRepetido
      color={config.primary_color}
      numeroPedido={duplicado.numero_pedido}
      verPedidoHref={duplicado.id ? `/${window.location.pathname.split('/').filter(Boolean)[0]}/pedido/${duplicado.id}` : null}
      onVolver={() => { setDuplicado(null); operacionRef.current = null; confirmarRef.current = false }}
      onContinuar={() => { confirmarRef.current = true; setDuplicado(null); if (paso === 'transferencia') confirmarTransferencia(); else confirmarPago() }}
    />
  ) : null

  // ── Aviso de posible duplicado (opción C, CTO 13/11; D1 14/11) ──
  const modalBloqueo = bloqueo ? (
    <AdvertenciaPedidoRepetido
      modo="pedido_activo"
      color={config.primary_color}
      numeroPedido={bloqueo.numero_pedido}
      verPedidoHref={bloqueo.id ? `/${window.location.pathname.split('/').filter(Boolean)[0]}/pedido/${bloqueo.id}` : null}
      onVolver={() => { setBloqueo(null); operacionRef.current = null; confirmarRef.current = false; confirmarOtroRef.current = false }}
      onContinuar={() => { confirmarOtroRef.current = true; setBloqueo(null); if (paso === 'transferencia') confirmarTransferencia(); else confirmarPago() }}
    />
  ) : null

  // ── DATOS ──
  if (paso === 'datos') return (
    <div className="min-h-screen flex flex-col" style={{ backgroundColor: '#ffffff' }}>
      <Header onBack={onVolver} title={esTakeaway ? 'Tu pedido para retirar' : 'Datos de entrega'} />
      <div className="flex-1 overflow-y-auto px-4 pt-4 pb-48">
        {!esTakeaway && (
          <div className="rounded-2xl px-4 py-3 mb-3 flex items-start gap-2.5 border"
            style={{ backgroundColor: config.primary_color + '0D', borderColor: config.primary_color + '33' }}>
            <span className="text-lg leading-none mt-0.5">🛵</span>
            <p className="text-sm text-neutral-600 leading-snug">
              <span className="font-bold" style={{ color: config.primary_color }}>Dirección completa = pedido más rápido.</span> No te olvides del número, piso y depto si tenés.
            </p>
          </div>
        )}
        <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm p-4 mb-4 space-y-4">
          {!esTakeaway && libreta.direcciones.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-neutral-500 mb-2">📍 Tus direcciones</p>
              <div className="space-y-2">
                {libreta.direcciones.map(d => {
                  const activa = normDir(datos.direccion) === normDir(d.direccion) && normDir(datos.entre_calles) === normDir(d.entre_calles)
                  return (
                    <div key={normDir(d.direccion)} className="flex items-stretch gap-2">
                      <button type="button" onClick={() => usarDireccion(d)}
                        className={`flex-1 text-left px-3.5 py-2.5 rounded-xl border text-sm transition-colors ${activa ? 'font-bold' : 'text-neutral-600 border-neutral-200 bg-white'}`}
                        style={activa ? { borderColor: config.primary_color, backgroundColor: config.primary_color + '0D', color: config.primary_color } : undefined}>
                        <span className="block leading-snug">{d.direccion}</span>
                        {d.entre_calles && <span className="block text-xs text-neutral-400 font-normal">entre {d.entre_calles}</span>}
                      </button>
                      <button type="button" onClick={() => quitarDireccion(d)} aria-label={`Borrar ${d.direccion}`}
                        className="px-3 rounded-xl border border-neutral-200 text-neutral-400 text-sm bg-white">✕</button>
                    </div>
                  )
                })}
                <button type="button" onClick={() => setDatos(prev => ({ ...prev, direccion: '', entre_calles: '' }))}
                  className="text-xs font-semibold underline text-neutral-500">+ Usar otra dirección</button>
              </div>
            </div>
          )}
          {[
            { key: 'nombre', label: esTakeaway ? 'Tu nombre' : 'Nombre y apellido', placeholder: 'Juan García', type: 'text', required: true },
            // JC 30/09: TA también pide teléfono — si no retira a horario, el local llama
            { key: 'telefono', label: 'Teléfono', placeholder: '3491 123456', type: 'tel', required: true },
            ...(esTakeaway ? [] : [
              { key: 'direccion', label: 'Dirección (calle, número, piso y depto)', placeholder: 'San Martín 456, 2° B', type: 'text', required: true },
              { key: 'entre_calles', label: 'Entre calles', placeholder: '268 y 270', type: 'text', required: true },
            ] as const),
          ].map(({ key, label, placeholder, type, required }) => (
            <div key={key}>
              <label className="text-xs font-semibold text-neutral-500 mb-1 block">
                {label} {required && <span className="text-red-400">*</span>}
              </label>
              <input
                type={type}
                value={datos[key as keyof DatosDelivery]}
                onChange={e => setDatos(prev => ({ ...prev, [key]: e.target.value }))}
                placeholder={placeholder}
                className={`w-full px-4 py-3 rounded-xl border text-base bg-white outline-none transition-colors ${
                  erroresCampos[key as keyof DatosDelivery]
                    ? 'border-red-300 focus:border-red-400'
                    : 'border-neutral-200 focus:border-neutral-400'
                }`}
              />
              {erroresCampos[key as keyof DatosDelivery] && (
                <p className="text-xs text-red-400 mt-1">{erroresCampos[key as keyof DatosDelivery]}</p>
              )}
            </div>
          ))}
        </div>
        {(libreta.nombre || libreta.telefono || libreta.direcciones.length > 0) && (
          <p className="text-center -mt-2 mb-4">
            <button type="button" onClick={olvidarTodo} className="text-xs text-neutral-400 underline">Borrar mis datos guardados en este celular</button>
          </p>
        )}

        {slotsRetiro.length > 0 && (
          <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm p-4 mb-4">
            <p className="text-xs font-semibold text-neutral-500 mb-2">{esTakeaway ? '¿Cuándo lo retirás?' : '🚚 ¿Cuándo lo querés recibir?'}</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => setHoraRetiro(null)}
                className={`px-3.5 py-2 rounded-xl text-sm font-bold border transition-colors ${horaRetiro === null ? 'text-white border-transparent' : 'bg-white text-neutral-500 border-neutral-200'}`}
                style={horaRetiro === null ? { backgroundColor: config.primary_color } : undefined}>
                ⚡ Lo antes posible
              </button>
              {slotsRetiro.map(s => (
                <button key={s.iso} type="button" onClick={() => setHoraRetiro(s.iso)}
                  className={`px-3.5 py-2 rounded-xl text-sm font-bold border transition-colors ${horaRetiro === s.iso ? 'text-white border-transparent' : 'bg-white text-neutral-500 border-neutral-200'}`}
                  style={horaRetiro === s.iso ? { backgroundColor: config.primary_color } : undefined}>
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="fixed bottom-0 left-0 right-0 bg-white border-t border-neutral-100 px-4 pt-3 pb-6 shadow-lg">
        <ResumenTotal subtotal={subtotal} costoEnvio={costoEnvio} envioAlCadete={envioAlCadete} total={total} config={config} esTakeaway={esTakeaway} />
        <button onClick={confirmarDatos}
          className="w-full py-4 rounded-2xl text-white font-bold text-base shadow-md active:scale-98 transition-all"
          style={{ backgroundColor: config.primary_color }}>
          Continuar al pago →
        </button>
      </div>
    </div>
  )

  // ── PAGO ──
  if (paso === 'pago') {
    const metodos: { id: string; label: string; desc: string }[] = []
    if (pagosSucursal?.acepta_efectivo) metodos.push({ id: 'efectivo', label: esTakeaway ? 'Efectivo al retirar' : 'Efectivo al repartidor', desc: esTakeaway ? 'Pagás cuando retires tu pedido' : 'Pagás cuando llegue tu pedido' })
    if (pagosSucursal?.acepta_transferencia) metodos.push({ id: 'transferencia', label: 'Transferencia bancaria', desc: `Alias: ${pagosSucursal.cbu_transferencia ?? ''}${pagosSucursal.titular_transferencia ? ` · a nombre de ${pagosSucursal.titular_transferencia}` : ''}` })
    // FASE 4: acepta_mp llega RESUELTO del server (credencial usable + checkbox + llave del canal)
    if (mpPermitido && pagosSucursal?.acepta_mp) metodos.push({ id: 'mp', label: 'Mercado Pago', desc: 'Pagá con QR o link' })
    // F-C: fin del fallback que resucitaba efectivo con lista vacía — si la
    // config no deja ningún medio, se dice de frente (y el server igual manda).

    return (
      <div className="min-h-screen flex flex-col" style={{ backgroundColor: '#ffffff' }}>
        <Header onBack={() => setPaso('datos')} title="Método de pago" />
        <div className="flex-1 overflow-y-auto px-4 pt-4 pb-6">
          <div className="bg-white rounded-2xl border border-neutral-100 p-4 mb-4">
            <p className="text-xs text-neutral-400 uppercase tracking-wide font-semibold mb-2">Entregar a</p>
            <p className="font-bold text-neutral-800">{datos.nombre}</p>
            <p className="text-sm text-neutral-500 mt-0.5">{datos.direccion}{datos.entre_calles ? ` (entre ${datos.entre_calles})` : ''}</p>
            <p className="text-sm text-neutral-500">{datos.telefono}</p>
          </div>

          <div className="space-y-3 mb-4">
            {metodos.map(m => (
              <button key={m.id} onClick={() => setMetodoPago(m.id)}
                className="w-full flex items-center gap-3 p-4 rounded-2xl border-2 transition-all bg-white text-left active:scale-98"
                style={metodoPago === m.id ? { borderColor: config.primary_color } : { borderColor: '#F3F4F6' }}>
                <div className="flex-1">
                  <p className="font-bold text-neutral-800">{m.label}</p>
                  <p className="text-neutral-400 text-sm mt-0.5">{m.desc}</p>
                </div>
                <div className="w-5 h-5 rounded-full border-2 flex items-center justify-center flex-shrink-0 transition-colors"
                  style={metodoPago === m.id ? { borderColor: config.primary_color, backgroundColor: config.primary_color } : { borderColor: '#D1D5DB' }}>
                  {metodoPago === m.id && <div className="w-2 h-2 bg-white rounded-full" />}
                </div>
              </button>
            ))}
          </div>

          <ResumenTotal subtotal={subtotal} costoEnvio={costoEnvio} envioAlCadete={envioAlCadete} total={total} config={config} esTakeaway={esTakeaway} />

          {errorPedido && (
                      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
                        <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => setErrorPedido(null)} />
                        <div className="relative bg-white rounded-3xl shadow-2xl w-full max-w-sm p-7 text-center">
                          <div className="text-5xl mb-3">⚠️</div>
                          <h3 className="font-black text-neutral-900 text-xl mb-2">No pudimos crear tu pedido</h3>
                          <p className="text-neutral-500 text-sm mb-6">{errorPedido}</p>
                          <button onClick={() => setErrorPedido(null)}
                            className="w-full py-3.5 rounded-2xl bg-neutral-900 text-white font-bold text-base active:scale-98 transition-all">
                            Entendido
                          </button>
                        </div>
                      </div>
                    )}

          {modalDuplicado}
          {modalBloqueo}

          {metodos.length === 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 mb-4 text-center">
              <p className="text-amber-800 text-sm font-semibold">😕 No hay medios de pago disponibles en este momento. Consultá en el local.</p>
            </div>
          )}
          {metodos.length > 0 && (
            <div className="rounded-2xl px-4 py-3 mb-3 flex items-start gap-2.5 border"
              style={{ backgroundColor: config.primary_color + '0D', borderColor: config.primary_color + '33' }}>
              <span className="text-lg leading-none mt-0.5">🔒</span>
              <p className="text-sm text-neutral-600 leading-snug">
                <span className="font-bold" style={{ color: config.primary_color }}>Elegí bien tu medio de pago.</span> Una vez confirmado el pedido no se puede cambiar.
              </p>
            </div>
          )}
          <button onClick={confirmarPago} disabled={creando || metodos.length === 0}
            className="w-full py-4 rounded-2xl text-white font-bold text-base shadow-md active:scale-98 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
            style={{ backgroundColor: config.primary_color }}>
            {creando ? <><Loader2 className="h-5 w-5 animate-spin" /> Procesando...</> : 'Confirmar pedido →'}
          </button>
        </div>
      </div>
    )
  }

  // ── TRANSFERENCIA ──
  if (paso === 'transferencia') return (
    <div className="min-h-screen flex flex-col" style={{ backgroundColor: '#ffffff' }}>
      <Header title="Transferencia bancaria" />
      {modalDuplicado}
      {modalBloqueo}
      <div className="flex-1 overflow-y-auto px-4 pt-4 pb-6">
        {reutilizado && pedidoNum !== null && (
          <div className="bg-blue-50 border border-blue-100 rounded-2xl p-3 mb-3">
            <p className="text-blue-700 text-sm font-semibold text-center">Ya teníamos tu pedido #{pedidoNum} esperando la transferencia. No se creó uno nuevo.</p>
          </div>
        )}
        <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm p-4 mb-4">
          <div className="bg-neutral-50 rounded-xl p-4 mb-3">
            <p className="text-xs text-neutral-400 uppercase tracking-wide mb-1">Monto a transferir</p>
            <p className="text-3xl font-black" style={{ color: config.primary_color }}>{formatPrecio(total)}</p>
          </div>
          {pagosSucursal?.cbu_transferencia && (
            <div className="rounded-xl p-4 mb-3 border-2" style={{ borderColor: config.primary_color, backgroundColor: `${config.primary_color}08` }}>
              <p className="text-xs text-neutral-400 uppercase tracking-wide mb-2">Alias / CBU — tocá para copiar</p>
              <button onClick={() => { navigator.clipboard.writeText(pagosSucursal.cbu_transferencia!); setCopiado(true); setTimeout(() => setCopiado(false), 2000) }}
                className="w-full text-left active:opacity-70 transition-opacity">
                <p className="font-black text-2xl break-all leading-tight" style={{ color: config.primary_color }}>{pagosSucursal.cbu_transferencia}</p>
              </button>
              {copiado
                ? <p className="text-green-600 text-sm font-bold mt-2 flex items-center gap-1"><Check className="h-4 w-4" /> ¡Copiado!</p>
                : <p className="text-xs mt-2" style={{ color: config.primary_color }}>Tocá el alias para copiarlo</p>
              }
              {pagosSucursal.titular_transferencia && (
                <p className="text-xs text-neutral-400 mt-2">A nombre de <span className="font-semibold text-neutral-600">{pagosSucursal.titular_transferencia}</span></p>
              )}
            </div>
          )}
          {pedidoNum !== null && (
            <div className="bg-amber-50 border border-amber-100 rounded-xl p-3">
              <p className="text-amber-700 text-xs text-center font-medium">Incluí el número de pedido #{pedidoNum} en el comentario</p>
            </div>
          )}
        </div>

        <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm p-4 mb-4">
          <p className="text-sm font-bold text-neutral-700 mb-1">Subir comprobante</p>
          <p className="text-xs text-neutral-400 mb-3">{prepagoTA ? '📎 Obligatorio — tu pedido se confirma con el comprobante' : 'Opcional pero recomendado — acelera la confirmación'}</p>
          {capturaPreview ? (
            <div className="relative rounded-xl overflow-hidden">
              <img src={capturaPreview} alt="Comprobante" className="w-full max-h-52 object-contain bg-neutral-50" />
              <button onClick={() => { setCaptura(null); setCapturaPreview(null); setErrorCaptura(null) }}
                className="absolute top-2 right-2 w-8 h-8 bg-red-500 text-white rounded-full flex items-center justify-center shadow active:scale-90">
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <button onClick={() => fileInputRef.current?.click()} disabled={leyendoPdf}
              className="w-full h-28 rounded-xl border-2 border-dashed border-neutral-200 bg-neutral-50 active:bg-neutral-100 transition-colors flex flex-col items-center justify-center gap-2 text-neutral-400">
              {leyendoPdf ? <Loader2 className="h-6 w-6 animate-spin" /> : <Upload className="h-6 w-6" />}
              <span className="text-sm font-medium">{leyendoPdf ? 'Leyendo el PDF...' : 'Subir captura o PDF'}</span>
            </button>
          )}
          <input ref={fileInputRef} type="file" accept={ACCEPT_SELECTOR_COMPROBANTE} className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) void handleCaptura(f); e.target.value = '' }} />
          {errorCaptura && <p className="text-xs font-semibold text-red-600 mt-2" role="alert">{errorCaptura}</p>}
        </div>

        {errorPedido && (
          <div className="bg-red-50 border border-red-200 rounded-2xl p-3 mb-3 text-center">
            <p className="text-red-600 text-sm font-semibold">{errorPedido}</p>
          </div>
        )}
        <button onClick={confirmarTransferencia} disabled={subiendoCaptura || creando || (prepagoTA && !pedidoRef.current && !captura)}
          className="w-full py-4 rounded-2xl text-white font-bold text-base shadow-md active:scale-98 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
          style={{ backgroundColor: config.primary_color }}>
          {(subiendoCaptura || creando) ? <><Loader2 className="h-5 w-5 animate-spin" /> {creando ? 'Confirmando...' : 'Subiendo...'}</> : (pedidoRef.current ? '✅ Ya realicé la transferencia' : '✅ Confirmar pedido')}
        </button>
      </div>
    </div>
  )

  // ── F-D (orden CTO 20/09): comprobante como imagen descargable ──
  // Canvas dibujado a mano — cero dependencias, cero infraestructura. Botón
  // explícito (gesto del usuario: robusto en iOS/Safari), nunca auto-descarga.
  // El cliente sin cuenta se lleva su evidencia; el flujo de compra no cambia.
  async function guardarComprobante() {
    const num = pedidoCreado?.numero ?? pedidoNum
    const cod = pedidoCreado?.codigo ?? codigoRetiro
    const comercio = ((dispositivo as unknown as { empresas?: { nombre?: string } }).empresas?.nombre) ?? ''
    // Logo del comercio (pedido JC): se intenta cargar con timeout — si falla
    // (red/CORS), el comprobante sale igual sin logo. La descarga nunca se
    // bloquea por una imagen.
    let logo: HTMLImageElement | null = null
    if (config.logo_url) {
      logo = await new Promise<HTMLImageElement | null>(res => {
        const im = new Image()
        im.crossOrigin = 'anonymous'
        const t = setTimeout(() => res(null), 2500)
        im.onload = () => { clearTimeout(t); res(im) }
        im.onerror = () => { clearTimeout(t); res(null) }
        im.src = config.logo_url as string
      })
    }
    const W = 640
    // PROMOS: cada combo es UN renglón con sus componentes agrupados debajo (solo visual)
    const filasComp = armarFilas(carrito)
    const lineasPx = filasComp.reduce((a, f) => a + 34 + (f.tipo === 'combo' ? f.lineas.length * 28 : 0), 0) + (costoEnvio > 0 ? 34 : 0)
    const H = 460 + lineasPx + (esTakeaway && cod ? 110 : 0) + (esTakeaway && cod && (horaConfirmada || slotsRetiro.length > 0) ? 40 : 0) + (logo ? 96 : 0)
    const cv = document.createElement('canvas')
    cv.width = W; cv.height = H
    const cx = cv.getContext('2d')
    if (!cx) return
    // fondo blanco
    cx.fillStyle = '#ffffff'; cx.fillRect(0, 0, W, H)
    let y = 56
    cx.textAlign = 'center'; cx.fillStyle = '#171717'
    if (logo) {
      const maxH = 72, maxW = 260
      const esc = Math.min(maxH / logo.height, maxW / logo.width, 1)
      const lw = logo.width * esc, lh = logo.height * esc
      try { cx.drawImage(logo, (W - lw) / 2, y - 34, lw, lh); y += lh + 14 } catch { /* canvas tainted: seguimos sin logo */ }
    }
    if (comercio) { cx.font = 'bold 26px system-ui, sans-serif'; cx.fillText(comercio, W / 2, y); y += 30 }
    cx.font = '13px system-ui, sans-serif'; cx.fillStyle = '#a3a3a3'
    cx.fillText('COMPROBANTE DE PEDIDO · ' + new Date().toLocaleString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }), W / 2, y); y += 44
    // número
    cx.fillStyle = config.primary_color || '#171717'
    cx.font = '900 84px system-ui, sans-serif'
    cx.fillText('#' + (num ?? ''), W / 2, y + 40); y += 96
    // código de retiro (TA)
    if (esTakeaway && cod) {
      cx.font = '12px system-ui, sans-serif'; cx.fillStyle = '#a3a3a3'
      cx.fillText('CÓDIGO DE RETIRO', W / 2, y); y += 34
      cx.font = '900 52px ui-monospace, monospace'; cx.fillStyle = config.primary_color || '#171717'
      cx.fillText(cod, W / 2, y); y += 44
      // hora de retiro elegida (matriz F-C test 8): el dato que el mostrador y
      // el cliente van a mirar juntos — al comprobante también
      const horaComprobante = horaConfirmada
        ? new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(horaConfirmada))
        : (slotsRetiro.length > 0 ? `desde las ${slotsRetiro[0].label}` : null)
      if (horaComprobante) {
        cx.font = 'bold 20px system-ui, sans-serif'; cx.fillStyle = '#404040'
        cx.fillText(`🕐 Retiro: ${horaComprobante}`, W / 2, y); y += 36
        if (direccionRetiro) { cx.font = 'bold 18px system-ui, sans-serif'; cx.fillText(`📍 ${direccionRetiro}`, W / 2, y); y += 32 }
      }
    }
    // separador
    cx.strokeStyle = '#e5e5e5'; cx.beginPath(); cx.moveTo(48, y); cx.lineTo(W - 48, y); cx.stroke(); y += 34
    // detalle
    cx.textAlign = 'left'; cx.font = '16px system-ui, sans-serif'
    for (const f of filasComp) {
      cx.fillStyle = '#404040'
      if (f.tipo === 'combo') {
        const nomC = `🎁 ${f.nombre}`
        cx.fillText(nomC.length > 44 ? nomC.slice(0, 43) + '…' : nomC, 48, y)
        cx.textAlign = 'right'; cx.fillText(formatPrecio(f.precio), W - 48, y)
        cx.textAlign = 'left'; y += 30
        cx.font = '14px system-ui, sans-serif'; cx.fillStyle = '#737373'
        for (const l of f.lineas) {
          const t = `${l.grupo ? l.grupo + ': ' : ''}${l.n > 1 ? l.n + '× ' : ''}${l.nombre}${l.opciones ? ' · ' + l.opciones : ''}`
          cx.fillText('   ' + (t.length > 56 ? t.slice(0, 55) + '…' : t), 48, y); y += 28
        }
        cx.font = '16px system-ui, sans-serif'; y += 4
        continue
      }
      const it = f.item
      const nom = `${it.cantidad > 1 ? it.cantidad + '× ' : ''}${it.nombre_producto} — ${it.nombre_presentacion}`
      cx.fillText(nom.length > 44 ? nom.slice(0, 43) + '…' : nom, 48, y)
      cx.textAlign = 'right'; cx.fillText(formatPrecio(it.precio * it.cantidad), W - 48, y)
      cx.textAlign = 'left'; y += 34
    }
    if (costoEnvio > 0) {
      cx.fillStyle = '#737373'; cx.fillText(esTakeaway ? 'Servicio de retiro' : 'Envío', 48, y)
      cx.textAlign = 'right'; cx.fillText(formatPrecio(costoEnvio), W - 48, y)
      cx.textAlign = 'left'; y += 34
    }
    cx.strokeStyle = '#e5e5e5'; cx.beginPath(); cx.moveTo(48, y); cx.lineTo(W - 48, y); cx.stroke(); y += 40
    cx.font = '900 26px system-ui, sans-serif'; cx.fillStyle = '#171717'
    cx.fillText('TOTAL', 48, y)
    cx.textAlign = 'right'; cx.fillStyle = config.primary_color || '#171717'; cx.fillText(formatPrecio(totalFinal), W - 48, y)
    // pie
    y += 48; cx.textAlign = 'center'; cx.font = '13px system-ui, sans-serif'; cx.fillStyle = '#a3a3a3'
    cx.fillText(esTakeaway ? 'Presentá este comprobante al retirar tu pedido' : 'Presentá este comprobante al recibir tu pedido', W / 2, y)
    // descarga (gesto del usuario)
    cv.toBlob(blob => {
      if (!blob) return
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `pedido-${num ?? 'coneos'}${cod ? '-' + cod : ''}.png`
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
    }, 'image/png')
  }

  // ── ÉXITO ──
  return (
    <div className="min-h-screen flex flex-col items-center justify-center px-5" style={{ backgroundColor: '#ffffff' }}>
      <div className="w-full max-w-sm">
        {config.logo_url && <img src={config.logo_url} alt="Logo" width={140} height={56} className="object-contain mx-auto mb-6" />}
        <div className="w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4 shadow-md" style={{ backgroundColor: config.primary_color }}>
          <CheckCircle className="h-9 w-9 text-white" />
        </div>
        <h1 className="text-2xl font-black text-center mb-1" style={{ color: config.primary_color }}>¡Pedido confirmado!</h1>
        {!esTakeaway && (
          <a href={`/${window.location.pathname.split('/').filter(Boolean)[0]}/pedido/${(pedidoCreado as { id?: string } | null)?.id ?? pedidoId ?? ''}`}
            className="block w-full text-center py-4 rounded-2xl text-white font-black text-lg shadow-sm mb-4 mt-3"
            style={{ backgroundColor: config.primary_color }}>
            🛵 Seguir mi pedido
          </a>
        )}
        <p className="text-neutral-400 text-sm text-center mb-6">{esTakeaway ? (() => {
          // Condición CTO: mostrar SOLO la hora confirmada por el server (viaja
          // en la respuesta únicamente si quedó guardada; fallo = ASAP honesto)
          const horaConf = horaConfirmada
          return horaConf ? 'Tu pedido quedó registrado' : 'Tu pedido quedó registrado para retirar'
        })() : `Te contactaremos al ${datos.telefono}`}</p>

        <div className="bg-white rounded-2xl border border-neutral-100 shadow-sm p-5 mb-4">
          <div className="text-center mb-4">
            <p className="text-neutral-400 text-xs uppercase tracking-wide mb-1">Número de pedido</p>
            <p className="font-black" style={{ fontSize: '4rem', lineHeight: 1, color: config.primary_color }}>#{pedidoCreado?.numero ?? pedidoNum}</p>
          </div>
          {esTakeaway && (
            <div className="text-center mb-4 rounded-2xl py-4" style={{ backgroundColor: `${config.primary_color}0d` }}>
              <p className="text-neutral-400 text-xs uppercase tracking-wide mb-1">Código de retiro</p>
              <p className="font-black tracking-[0.3em]" style={{ fontSize: '3.2rem', lineHeight: 1, color: config.primary_color }}>{pedidoCreado?.codigo ?? codigoRetiro}</p>
              <p className="text-neutral-500 text-xs mt-2 font-semibold">Mostrá este código al retirar tu pedido</p>
              {direccionRetiro && <p className="text-neutral-800 text-lg font-black mt-3 leading-snug px-2">📍 Retirás en: {direccionRetiro}</p>}
              {horaConfirmada ? (
                <p className="inline-block mt-3 px-4 py-2 rounded-xl text-white font-bold text-base" style={{ backgroundColor: config.primary_color }}>
                  🕐 Retiralo a las {new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(horaConfirmada))}
                </p>
              ) : slotsRetiro.length > 0 ? (
                // "Lo antes posible": el dato útil es el PRÓXIMO retiro posible,
                // no el rango del día entero (pedido JC, matriz F-C)
                <p className="inline-block mt-3 px-4 py-2 rounded-xl text-white font-bold text-base" style={{ backgroundColor: config.primary_color }}>
                  🕐 Retiralo desde las {slotsRetiro[0].label}
                </p>
              ) : (
                horarioTexto && <p className="text-neutral-400 text-xs mt-1">🕗 Horario de retiro: {horarioTexto}</p>
              )}
            </div>
          )}
          {!esTakeaway && horaConfirmada && (
            <div className="text-center mb-4">
              <p className="inline-block px-4 py-2 rounded-xl text-white font-bold text-base" style={{ backgroundColor: config.primary_color }}>
                🚚 Entrega: a las {new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(horaConfirmada))}
              </p>
            </div>
          )}
          <div className="border-t border-neutral-100 pt-4 space-y-1.5">
            <p className="text-sm text-neutral-600"><span className="font-semibold">Nombre:</span> {datos.nombre}</p>
            {!esTakeaway && <p className="text-sm text-neutral-600"><span className="font-semibold">Dirección:</span> {datos.direccion}</p>}
            {!esTakeaway && datos.entre_calles && <p className="text-sm text-neutral-600"><span className="font-semibold">Entre:</span> {datos.entre_calles}</p>}
            {!esTakeaway && <p className="text-sm text-neutral-600"><span className="font-semibold">Tel:</span> {datos.telefono}</p>}
            <p className="text-sm font-bold mt-2 pt-2 border-t border-neutral-100" style={{ color: config.primary_color }}>Total: {formatPrecio(totalFinal)}</p>
            {metodoFinal === 'efectivo' && <p className="text-xs text-amber-600">💵 {esTakeaway ? 'Pagás en el mostrador al retirar' : 'Pagás al repartidor cuando llegue'}</p>}
            {metodoFinal === 'mp' && <p className="text-xs text-emerald-600 font-semibold">💳 Pagado con Mercado Pago ✓</p>}
            {metodoFinal === 'transferencia' && <p className="text-xs text-blue-600">📲 Transferencia {captura ? 'enviada ✓' : 'pendiente de confirmación'}</p>}
            {benefPesosPorPunto && (() => {
              const base = carrito.reduce((s, i) => s + (i.precio > 0 ? i.precio * i.cantidad : 0), 0)
              const pts = Math.floor(base / benefPesosPorPunto)
              return pts > 0 ? <p className="text-xs text-green-600 font-semibold">🎁 Al pagar vas a sumar {pts} puntos con tu celu</p> : null
            })()}
          </div>
        </div>

        <button onClick={guardarComprobante}
          className="w-full py-3.5 rounded-2xl text-white font-bold text-sm active:opacity-80 transition-opacity mb-3 shadow-sm"
          style={{ backgroundColor: config.primary_color }}>
          ⬇️ Guardar comprobante
        </button>
        <button onClick={() => {
            // CICLO 2 (5b, pedido JC): si el cliente llegó por la App Pública
            // (?desde=app — anti-loop y retorno: las dos caras de la misma
            // navegación), "otro pedido" vuelve al INICIO de la app, no al
            // canal donde cayó. El token se conserva (passthrough) para que
            // una próxima vuelta por Delivery mantenga su dispositivo. Sin
            // el parámetro: comportamiento de siempre (onNuevoPedido).
            try {
              const q = new URLSearchParams(window.location.search)
              if (q.get('desde') === 'app') {
                const partes = window.location.pathname.split('/').filter(Boolean)
                const tk = q.get('token')
                if (partes[0] && partes[2]) {
                  window.location.href = `/${partes[0]}/pedidos/${partes[2]}${tk ? `?token=${encodeURIComponent(tk)}` : ''}`
                  return
                }
              }
            } catch {}
            onNuevoPedido()
          }}
          className="w-full py-3.5 rounded-2xl border-2 border-neutral-200 text-neutral-600 font-semibold text-sm active:bg-neutral-50 transition-colors">
          Hacer otro pedido
        </button>
      </div>
    </div>
  )
}
