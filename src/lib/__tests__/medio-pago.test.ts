// Cambio de medio de pago (JC 16/12): RUTAS REALES /api/pedidos/estado (metodo_real al cobrar) y /api/pedidos/medio-pago (pedido ya cobrado)
// contra un shim PostgREST EN MEMORIA + una Edge Function falsa que registra qué se le pidió (NO es Supabase ni ARCA real).
// Ejecutar: npx tsx --test src/lib/__tests__/medio-pago.test.ts
import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

type Row = Record<string, unknown>
const T: Record<string, Row[]> = {}
let edge: { accion: string; body: Row }[] = []
let edgeNC: { ok: boolean; error?: string } = { ok: true }
let server: http.Server
const EMP = 'e0000000-0000-4000-8000-000000000001', SUC = 's0000000-0000-4000-8000-000000000001', PED = 'p0000000-0000-4000-8000-000000000001', OP = 'a0000000-0000-4000-8000-000000000001'

function match(row: Row, url: URL) {
  for (const [k, v] of url.searchParams.entries()) {
    if (['select', 'order', 'limit'].includes(k)) continue
    if (v.startsWith('eq.') && String(row[k]) !== v.slice(3)) return false
    if (v.startsWith('neq.') && String(row[k]) === v.slice(4)) return false
    if (v === 'is.null' && row[k] != null) return false
    if (v.startsWith('in.(') && !v.slice(4, -1).split(',').includes(String(row[k]))) return false
  }
  return true
}
function arrancar(): Promise<number> {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
      const url = new URL(req.url!, 'http://x'); const body = raw ? JSON.parse(raw) : undefined
      const out = (st: number, d: unknown) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(d === undefined ? '' : JSON.stringify(d)) }
      if (url.pathname === '/functions/v1/arca-facturar') {
        edge.push({ accion: body.accion, body })
        return out(200, body.accion === 'nota_credito' ? edgeNC : { ok: true, cae: '123', nro_cbte: 1 })
      }
      const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/)
      if (rpc) return out(200, rpc[1] === 'pedidos_en_revision' ? (T.__retenidos ?? []) : [])
      const t = url.pathname.match(/^\/rest\/v1\/(\w+)$/)?.[1]; if (!t) return out(404, {})
      const filas = (T[t] ??= []); const obj = String(req.headers.accept ?? '').includes('vnd.pgrst.object')
      if (req.method === 'GET') { const m = filas.filter(r => match(r, url)); if (obj) return m[0] ? out(200, m[0]) : out(406, { code: 'PGRST116', message: 'no rows' }); return out(200, m) }
      if (req.method === 'PATCH') {
        const m = filas.filter(r => match(r, url))
        // columna inexistente (SQL de auditoría sin aplicar) → 400, como PostgREST
        if (t === 'pedidos' && body && 'metodo_pago_original' in body && T.__sin_sql?.length) return out(400, { code: '42703', message: 'column does not exist' })
        m.forEach(r => Object.assign(r, body)); return out(200, m)
      }
      if (req.method === 'POST') { const nuevo = Array.isArray(body) ? body : [body]; filas.push(...nuevo); return out(201, nuevo) }
      out(200, [])
    })
  })
  return new Promise(r => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)))
}
let ESTADO: (r: Request) => Promise<Response>, MEDIO: (r: Request) => Promise<Response>
before(async () => {
  const port = await arrancar()
  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`; process.env.SUPABASE_SERVICE_ROLE_KEY = 'clave-de-prueba-no-real'
  ESTADO = (await import('../../app/api/pedidos/estado/route')).POST as typeof ESTADO
  MEDIO = (await import('../../app/api/pedidos/medio-pago/route')).POST as typeof MEDIO
})
after(() => server?.close())
const ped = (extra: Row = {}): Row => ({ id: PED, estado: 'PENDING_PAYMENT', metodo_pago: 'transferencia', pagado: true, total: 1000, notas: null, empresa_id: EMP, sucursal_id: SUC, tipo_pedido: 'kiosk', numero_mesa: null, transferencia_cuenta_id: null, mp_credencial_id: null, ...extra })
beforeEach(() => {
  edge = []; edgeNC = { ok: true }
  for (const k of Object.keys(T)) delete T[k]
  T.pedidos = [ped()]
  T.facturacion_config = [{ id: 'f1', empresa_id: EMP, sucursal_id: null, es_fallback: true, estado: 'validado', activo: true, auto_facturar: true, metodos_auto: ['transferencia'], cert_pem: 'x', key_pem: 'y' }]
  T.facturas = []
})
const post = (fn: (r: Request) => Promise<Response>, b: unknown) => fn(new Request('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }))
const cobrar = (metodo_real?: unknown, estado_nuevo = 'PAID') => post(ESTADO, { pedido_id: PED, estado_nuevo, operador_id: OP, ...(metodo_real !== undefined ? { metodo_real } : {}) })
const cambiar = (metodo_nuevo: unknown) => post(MEDIO, { pedido_id: PED, metodo_nuevo, operador_id: OP })
const fila = () => T.pedidos[0]

describe('cobrar con el medio real', () => {
  test('C1 eligió transferencia, se cobra efectivo → queda efectivo, NO se factura, auditoría', async () => {
    assert.equal((await cobrar('efectivo')).status, 200)
    assert.equal(fila().metodo_pago, 'efectivo'); assert.equal(fila().estado, 'PREPARING'); assert.equal(edge.length, 0)
    assert.equal(fila().metodo_pago_original, 'transferencia'); assert.equal(fila().metodo_pago_cambiado_por, OP); assert.ok(fila().metodo_pago_cambiado_at)
  })
  test('C2 eligió efectivo, se cobra transferencia → queda transferencia y SE FACTURA una vez', async () => {
    fila().metodo_pago = 'efectivo'
    assert.equal((await cobrar('transferencia')).status, 200)
    assert.equal(fila().metodo_pago, 'transferencia'); assert.equal(edge.filter(e => e.accion === 'facturar').length, 1)
  })
  test('C3 sin metodo_real → byte a byte como antes (transferencia se factura)', async () => {
    assert.equal((await cobrar()).status, 200)
    assert.equal(fila().metodo_pago, 'transferencia'); assert.equal(fila().metodo_pago_original, undefined); assert.equal(edge.length, 1)
  })
  test('C4 metodo_real igual al elegido → no cambia ni audita', async () => {
    assert.equal((await cobrar('transferencia')).status, 200); assert.equal(fila().metodo_pago_original, undefined)
  })
  test('C5 delivery transferencia → efectivo: cobra el cadete (pagado=false) y no se factura', async () => {
    Object.assign(fila(), { tipo_pedido: 'delivery', pagado: true })
    assert.equal((await cobrar('efectivo')).status, 200); assert.equal(fila().pagado, false); assert.equal(edge.length, 0)
  })
  test('C6 delivery efectivo (pagado=false) → transferencia: queda pagado y se factura', async () => {
    Object.assign(fila(), { tipo_pedido: 'delivery', metodo_pago: 'efectivo', pagado: false })
    assert.equal((await cobrar('transferencia')).status, 200); assert.equal(fila().pagado, true); assert.equal(edge.length, 1)
  })
  test('C7 pedido MP / valor inválido / ya cobrado → 400 y NADA cambia', async () => {
    fila().metodo_pago = 'mp'; assert.equal((await cobrar('efectivo')).status, 400); assert.equal(fila().estado, 'PENDING_PAYMENT'); assert.equal(fila().metodo_pago, 'mp')
    fila().metodo_pago = 'transferencia'; assert.equal((await cobrar('debito')).status, 400); assert.equal(fila().estado, 'PENDING_PAYMENT')
    fila().estado = 'PREPARING'; assert.equal((await cobrar('efectivo')).status, 400); assert.equal(fila().metodo_pago, 'transferencia')
    assert.equal(edge.length, 0)
  })
  test('C8 pedido en revisión (retenido) → 409 y no cambia el medio', async () => {
    T.__retenidos = [{ pedido_id: PED, revision_estado: 'PENDIENTE' }]
    assert.equal((await cobrar('efectivo')).status, 409); assert.equal(fila().metodo_pago, 'transferencia'); assert.equal(fila().estado, 'PENDING_PAYMENT')
  })
  test('C9 SQL de auditoría sin aplicar → el cobro y el cambio igual se hacen', async () => {
    T.__sin_sql = [{}]
    assert.equal((await cobrar('efectivo')).status, 200); assert.equal(fila().metodo_pago, 'efectivo'); assert.equal(fila().estado, 'PREPARING')
  })
})

describe('corregir el medio de un pedido ya cobrado', () => {
  test('P1 cobrado y facturado como transferencia, era efectivo → Nota de Crédito automática (una)', async () => {
    Object.assign(fila(), { estado: 'PREPARING' }); T.facturas = [{ id: 'x', pedido_id: PED, empresa_id: EMP, tipo_cbte: 11, estado: 'emitida' }]
    const r = await cambiar('efectivo'); const d = await r.json()
    assert.equal(r.status, 200); assert.equal(d.fiscal, 'nc'); assert.equal(fila().metodo_pago, 'efectivo')
    assert.deepEqual(edge.map(e => e.accion), ['nota_credito']); assert.equal(fila().metodo_pago_original, 'transferencia')
  })
  test('P2 ya tenía NC → no se emite otra, avisa, el medio igual cambia', async () => {
    Object.assign(fila(), { estado: 'DELIVERED' }); T.facturas = [{ pedido_id: PED, empresa_id: EMP, tipo_cbte: 11, estado: 'emitida' }, { pedido_id: PED, empresa_id: EMP, tipo_cbte: 13, estado: 'emitida' }]
    const d = await (await cambiar('efectivo')).json(); assert.equal(edge.length, 0); assert.ok(d.aviso); assert.equal(fila().metodo_pago, 'efectivo')
  })
  test('P3 la NC falla → el medio queda cambiado pero hay aviso claro', async () => {
    Object.assign(fila(), { estado: 'READY' }); T.facturas = [{ pedido_id: PED, empresa_id: EMP, tipo_cbte: 11, estado: 'emitida' }]; edgeNC = { ok: false, error: 'ARCA caído' }
    const d = await (await cambiar('efectivo')).json(); assert.equal(d.ok, true); assert.match(d.aviso, /NO se emitió/); assert.equal(fila().metodo_pago, 'efectivo')
  })
  test('P4 cobrado como efectivo (sin factura), era transferencia → se factura', async () => {
    Object.assign(fila(), { estado: 'PREPARING', metodo_pago: 'efectivo' })
    const d = await (await cambiar('transferencia')).json(); assert.equal(d.fiscal, 'factura'); assert.deepEqual(edge.map(e => e.accion), ['facturar'])
  })
  test('P5 sin factura previa, transferencia → efectivo: no hay nada que anular', async () => {
    Object.assign(fila(), { estado: 'PREPARING' }); const d = await (await cambiar('efectivo')).json(); assert.equal(d.fiscal, 'nada'); assert.equal(edge.length, 0)
  })
  test('P6 delivery en efectivo sin entregar → transferencia: pagado=true y se factura', async () => {
    Object.assign(fila(), { estado: 'PREPARING', metodo_pago: 'efectivo', tipo_pedido: 'delivery', pagado: false })
    await cambiar('transferencia'); assert.equal(fila().pagado, true); assert.equal(edge.length, 1)
  })
  test('P7 ya facturado y pasa a un medio que SÍ se factura → no hay NC ni factura doble', async () => {
    Object.assign(fila(), { estado: 'PREPARING', metodo_pago: 'efectivo' }); T.facturas = [{ pedido_id: PED, empresa_id: EMP, tipo_cbte: 11, estado: 'emitida' }]
    await cambiar('transferencia'); assert.equal(edge.length, 0)
  })
  test('P8 pendiente / mesa / MP / mismo medio / inválido / retenido → rechazado sin cambios', async () => {
    assert.equal((await cambiar('efectivo')).status, 409)                       // PENDING_PAYMENT: se cambia al cobrar
    Object.assign(fila(), { estado: 'PREPARING', numero_mesa: 3 }); assert.equal((await cambiar('efectivo')).status, 409)
    Object.assign(fila(), { numero_mesa: null, metodo_pago: 'mp' }); assert.equal((await cambiar('efectivo')).status, 409)
    Object.assign(fila(), { metodo_pago: 'efectivo' }); assert.equal((await cambiar('efectivo')).status, 409)
    assert.equal((await cambiar('debito')).status, 400)
    T.__retenidos = [{ pedido_id: PED, revision_estado: 'DUPLICADO' }]; assert.equal((await cambiar('transferencia')).status, 409)
    assert.equal(fila().metodo_pago, 'efectivo'); assert.equal(edge.length, 0)
  })
  test('P9 doble clic: el segundo cambio no repite la NC', async () => {
    Object.assign(fila(), { estado: 'PREPARING' }); T.facturas = [{ pedido_id: PED, empresa_id: EMP, tipo_cbte: 11, estado: 'emitida' }]
    const [a, b] = await Promise.all([cambiar('efectivo'), cambiar('efectivo')])
    assert.deepEqual([a.status, b.status].sort(), [200, 409]); assert.equal(edge.filter(e => e.accion === 'nota_credito').length, 1)
  })
})
