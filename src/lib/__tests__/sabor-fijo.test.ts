// Sabor fijo de una presentación (JC 18/12): aplicarSaborFijo contra un shim PostgREST EN MEMORIA (NO es Supabase real).
// Ejecutar: npx tsx --test src/lib/__tests__/sabor-fijo.test.ts
import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createClient } from '@supabase/supabase-js'
import { aplicarSaborFijo } from '../pedidos/sabor-fijo'
import type { Db } from '../pedidos/revision'

type Row = Record<string, unknown>
const T: Record<string, Row[]> = {}
let server: http.Server, db: Db, sinColumna = false
const EMP = 'e0000000-0000-4000-8000-000000000001', PED = 'p0000000-0000-4000-8000-000000000001'
const PRES_LIMON = 'a1', PRES_ART = 'a2', OP_LIMON = 'o1', IT1 = 'i1', IT2 = 'i2', IT3 = 'i3'

function match(row: Row, url: URL) {
  for (const [k, v] of url.searchParams.entries()) {
    if (['select', 'order', 'limit'].includes(k)) continue
    if (v.startsWith('eq.') && String(row[k]) !== v.slice(3)) return false
    if (v === 'not.is.null' && row[k] == null) return false
    if (v.startsWith('in.(') && !v.slice(4, -1).split(',').includes(String(row[k]))) return false
  }
  return true
}
before(async () => {
  server = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
      const url = new URL(req.url!, 'http://x'); const body = raw ? JSON.parse(raw) : undefined
      const out = (st: number, d: unknown) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)) }
      const t = url.pathname.match(/^\/rest\/v1\/(\w+)$/)?.[1]; if (!t) return out(404, {})
      if (t === 'presentaciones' && sinColumna) return out(400, { code: '42703', message: 'column presentaciones.opcion_fija_id does not exist' })
      const filas = (T[t] ??= [])
      if (req.method === 'GET') return out(200, filas.filter(r => match(r, url)))
      if (req.method === 'POST') { const n = Array.isArray(body) ? body : [body]; filas.push(...n); return out(201, n) }
      out(200, [])
    })
  })
  const port: number = await new Promise(r => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)))
  db = createClient(`http://127.0.0.1:${port}`, 'clave-de-prueba-no-real') as unknown as Db
})
after(() => server?.close())
beforeEach(() => {
  sinColumna = false
  for (const k of Object.keys(T)) delete T[k]
  T.presentaciones = [{ id: PRES_LIMON, opcion_fija_id: OP_LIMON }, { id: PRES_ART, opcion_fija_id: null }]
  T.opciones = [{ id: OP_LIMON, empresa_id: EMP, nombre: 'Limón', emoji: '🍋', color: '#ff0' }]
  T.pedido_items = [{ id: IT1, pedido_id: PED, presentacion_id: PRES_LIMON }, { id: IT2, pedido_id: PED, presentacion_id: PRES_ART }, { id: IT3, pedido_id: PED, presentacion_id: PRES_LIMON }]
  T.pedido_item_opciones = [{ pedido_item_id: IT2, opcion_id: 'x1', nombre_snap: 'Chocolate' }]
})
describe('sabor fijo', () => {
  test('F1 ítems de la presentación con sabor fijo reciben su opción; los demás no', async () => {
    assert.equal(await aplicarSaborFijo(db, PED, EMP), 2)
    const op = T.pedido_item_opciones
    assert.equal(op.length, 3)
    assert.deepEqual(op.filter(o => o.opcion_id === OP_LIMON).map(o => o.pedido_item_id).sort(), [IT1, IT3])
    assert.equal(op.find(o => o.pedido_item_id === IT1)!.nombre_snap, 'Limón'); assert.equal(op.find(o => o.pedido_item_id === IT1)!.emoji_snap, '🍋')
    assert.equal(op.filter(o => o.pedido_item_id === IT2).length, 1)        // el kilo "a elección" no se toca
  })
  test('F2 idempotente: segunda corrida no duplica', async () => {
    await aplicarSaborFijo(db, PED, EMP); assert.equal(await aplicarSaborFijo(db, PED, EMP), 0); assert.equal(T.pedido_item_opciones.length, 3)
  })
  test('F3 sin presentaciones con sabor fijo → no hace nada', async () => {
    T.presentaciones[0].opcion_fija_id = null; assert.equal(await aplicarSaborFijo(db, PED, EMP), 0); assert.equal(T.pedido_item_opciones.length, 1)
  })
  test('F4 SQL sin aplicar (columna inexistente) → 0, sin romper', async () => {
    sinColumna = true; assert.equal(await aplicarSaborFijo(db, PED, EMP), 0); assert.equal(T.pedido_item_opciones.length, 1)
  })
  test('F5 opción de otra empresa / inexistente → no se guarda', async () => {
    T.opciones[0].empresa_id = 'otra'; assert.equal(await aplicarSaborFijo(db, PED, EMP), 0)
  })
  test('F6 pedido sin ítems → 0', async () => { T.pedido_items = []; assert.equal(await aplicarSaborFijo(db, PED, EMP), 0) })
})
