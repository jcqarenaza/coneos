import type { SupabaseClient } from '@supabase/supabase-js'

// CIERRE DE CAJA — lógica de SERVIDOR (seguridad 01/01/2027).
//
// Antes la caja leía `pedidos` y escribía `cierres_caja` con el cliente del navegador:
// la tabla tenía que estar abierta a cualquiera y, sin una sesión de admin en esa PC,
// los totales del sistema daban $0. Ahora el navegador solo manda lo que contó;
// empresa, sucursal, quién cierra y los totales los decide el servidor.
//
// Identidad: misma cadena que /api/operacion/arqueo (dispositivo CAJA activo →
// sesión de operador ACTIVA de ese dispositivo → operador vigente con permiso de cobrar).

export const METODOS_CIERRE_KEYS = ['efectivo', 'transferencia', 'debito', 'credito', 'mp'] as const
const ESTADOS_COBRADOS = ['PAID', 'PREPARING', 'READY', 'DELIVERED']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGINA = 1000
const MAX_MONTO = 10_000_000_000
const MAX_OBS = 500

export interface RespuestaCierre { status: number; body: Record<string, unknown> }
const R = (status: number, body: Record<string, unknown>): RespuestaCierre => ({ status, body })
const ERR = (error: string, status: number) => R(status, { error })

interface Ctx { empresa_id: string; sucursal_id: string; operador_nombre: string }

async function autorizar(db: SupabaseClient, body: Record<string, unknown>): Promise<Ctx | null> {
  const deviceToken = typeof body.device_token === 'string' ? body.device_token : ''
  const sessionId = typeof body.session_id === 'string' ? body.session_id : ''
  if (deviceToken.length < 8 || deviceToken.length > 200 || !UUID_RE.test(sessionId)) return null

  const { data: disp } = await db.from('dispositivos')
    .select('id, empresa_id, sucursal_id, activo, tipo')
    .eq('device_token', deviceToken).maybeSingle()
  if (!disp || disp.activo !== true || disp.tipo !== 'CAJA') return null

  const { data: ses } = await db.from('operator_sessions')
    .select('id, operador_id, dispositivo_id, empresa_id, sucursal_id, estado')
    .eq('id', sessionId).maybeSingle()
  if (!ses || ses.estado !== 'ACTIVA') return null
  if (ses.dispositivo_id !== disp.id || ses.empresa_id !== disp.empresa_id || ses.sucursal_id !== disp.sucursal_id) return null

  const { data: op } = await db.from('operadores')
    .select('id, nombre, empresa_id, sucursal_id, puede_cobrar, activo, deleted_at')
    .eq('id', ses.operador_id).maybeSingle()
  if (!op || op.activo !== true || op.deleted_at) return null
  if (op.empresa_id !== disp.empresa_id) return null
  if (op.sucursal_id && op.sucursal_id !== disp.sucursal_id) return null
  if (op.puede_cobrar !== true) return null

  return { empresa_id: disp.empresa_id, sucursal_id: disp.sucursal_id, operador_nombre: String(op.nombre ?? '') }
}

// Corte desde el último cierre (o desde el inicio si nunca hubo). Total COBRADO = total − descuento.
async function calcular(db: SupabaseClient, ctx: Ctx): Promise<{ desde: string | null; totales: Record<string, number> } | null> {
  const ult = await db.from('cierres_caja').select('created_at')
    .eq('empresa_id', ctx.empresa_id).eq('sucursal_id', ctx.sucursal_id)
    .order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (ult.error) return null
  const desde: string | null = ult.data?.created_at ?? null

  const totales: Record<string, number> = {}
  for (const k of METODOS_CIERRE_KEYS) totales[k] = 0
  // La API devuelve como máximo 1000 filas por consulta: se pagina para no cortar el total.
  for (let inicio = 0; ; inicio += PAGINA) {
    let q = db.from('pedidos').select('total, metodo_pago, descuento_cobro')
      .eq('empresa_id', ctx.empresa_id).eq('sucursal_id', ctx.sucursal_id)
      .in('estado', ESTADOS_COBRADOS)
    if (desde) q = q.gt('created_at', desde)
    const { data, error } = await q.order('id').range(inicio, inicio + PAGINA - 1)
    if (error) return null
    for (const p of data ?? []) {
      const m = p.metodo_pago as string
      if (m in totales) totales[m] += Number(p.total) - Number(p.descuento_cobro ?? 0)
    }
    if ((data ?? []).length < PAGINA) break
  }
  for (const k of METODOS_CIERRE_KEYS) totales[k] = Math.round(totales[k] * 100) / 100
  return { desde, totales }
}

export async function procesarCierre(db: SupabaseClient, raw: unknown): Promise<RespuestaCierre> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ERR('Datos inválidos', 400)
  const body = raw as Record<string, unknown>
  const accion = body.accion
  if (accion !== 'preparar' && accion !== 'guardar') return ERR('Acción inválida', 400)

  const ctx = await autorizar(db, body)
  if (!ctx) return ERR('No autorizado', 403)

  // Lo declarado se valida antes de calcular.
  const declarados: Record<string, number> = {}
  let observaciones: string | null = null
  if (accion === 'guardar') {
    const d = body.declarados
    if (!d || typeof d !== 'object' || Array.isArray(d)) return ERR('Datos inválidos', 400)
    for (const [k, v] of Object.entries(d as Record<string, unknown>)) {
      if (!(METODOS_CIERRE_KEYS as readonly string[]).includes(k)) return ERR('Método de pago inválido', 400)
      if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > MAX_MONTO) return ERR('Monto inválido', 400)
      declarados[k] = v
    }
    if (Object.keys(declarados).length === 0) return ERR('Falta lo contado', 400)
    const obs = typeof body.observaciones === 'string' ? body.observaciones.trim().slice(0, MAX_OBS) : ''
    observaciones = obs || null
  }

  const calc = await calcular(db, ctx)
  if (!calc) return ERR('No se pudo calcular el período', 500)
  if (accion === 'preparar') return R(200, { desde: calc.desde, totales: calc.totales })

  let diferencia = 0
  for (const [k, v] of Object.entries(declarados)) diferencia += v - calc.totales[k]
  const { error } = await db.from('cierres_caja').insert({
    empresa_id: ctx.empresa_id, sucursal_id: ctx.sucursal_id,
    fecha: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }),
    totales_sistema: calc.totales, totales_declarados: declarados,
    diferencia: Math.round(diferencia * 100) / 100,
    observaciones, cerrado_por: ctx.operador_nombre || null,
  })
  if (error) {
    if (error.code === '23505') return ERR('La caja de hoy ya fue cerrada.', 409)
    return ERR('No se pudo guardar el cierre', 500)
  }
  return R(200, { ok: true })
}
