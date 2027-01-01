import test from 'node:test'
import assert from 'node:assert/strict'
import { procesarCierre } from '../caja-cierre'

const SES = '11111111-1111-4111-8111-111111111111'
type Fila = Record<string, unknown>

// Cliente falso: aplica eq/in/gt/order/limit/range sobre tablas en memoria.
function falso(tablas: Record<string, Fila[]>) {
  const insertados: Fila[] = []
  const db = {
    from(t: string) {
      let filas = [...(tablas[t] ?? [])]
      const q = {
        select: () => q,
        eq: (c: string, v: unknown) => { filas = filas.filter(f => f[c] === v); return q },
        in: (c: string, v: unknown[]) => { filas = filas.filter(f => v.includes(f[c])); return q },
        gt: (c: string, v: string) => { filas = filas.filter(f => String(f[c]) > v); return q },
        order: (c: string, o?: { ascending: boolean }) => {
          filas.sort((a, b) => String(a[c]).localeCompare(String(b[c])) * (o?.ascending === false ? -1 : 1)); return q
        },
        limit: (n: number) => { filas = filas.slice(0, n); return q },
        range: (a: number, b: number) => { filas = filas.slice(a, b + 1); return q },
        maybeSingle: async () => ({ data: filas[0] ?? null, error: null }),
        insert: async (f: Fila) => { insertados.push(f); return { error: null } },
        then: (ok: (r: { data: Fila[]; error: null }) => unknown) => ok({ data: filas, error: null }),
      }
      return q
    },
  }
  return { db: db as never, insertados }
}

function base(pedidos: Fila[] = [], cierres: Fila[] = []) {
  return {
    dispositivos: [{ id: 'd1', device_token: 'token-de-caja', empresa_id: 'e1', sucursal_id: 's1', activo: true, tipo: 'CAJA' }],
    operator_sessions: [{ id: SES, operador_id: 'o1', dispositivo_id: 'd1', empresa_id: 'e1', sucursal_id: 's1', estado: 'ACTIVA' }],
    operadores: [{ id: 'o1', nombre: 'Marina', empresa_id: 'e1', sucursal_id: 's1', puede_cobrar: true, activo: true, deleted_at: null }],
    pedidos, cierres_caja: cierres,
  }
}
const ped = (id: string, total: number, extra: Fila = {}) => ({
  id, empresa_id: 'e1', sucursal_id: 's1', estado: 'PAID', metodo_pago: 'efectivo', total, descuento_cobro: 0,
  created_at: '2026-12-31T20:00:00Z', ...extra,
})
const pedir = (accion: string, extra: Fila = {}) => ({ accion, device_token: 'token-de-caja', session_id: SES, ...extra })

test('sin identidad válida responde 403 y no escribe', async () => {
  const { db, insertados } = falso(base())
  for (const malo of [
    { device_token: 'otro-token-cualquiera' },
    { session_id: '22222222-2222-4222-8222-222222222222' },
    { device_token: undefined },
  ]) {
    const r = await procesarCierre(db, pedir('guardar', { declarados: { efectivo: 1 }, ...malo }))
    assert.equal(r.status, 403)
  }
  assert.equal(insertados.length, 0)
})

test('preparar: suma lo cobrado desde el último cierre, neto de descuento y sin ajenos', async () => {
  const { db } = falso(base([
    ped('a', 1000, { created_at: '2026-12-01T10:00:00Z' }),          // anterior al corte
    ped('b', 2000, { descuento_cobro: 200 }),
    ped('c', 500, { metodo_pago: 'mp' }),
    ped('d', 900, { estado: 'CANCELLED' }),
    ped('e', 700, { empresa_id: 'e2', sucursal_id: 's2' }),
  ], [{ empresa_id: 'e1', sucursal_id: 's1', created_at: '2026-12-15T00:00:00Z' }]))
  const r = await procesarCierre(db, pedir('preparar'))
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, { desde: '2026-12-15T00:00:00Z', totales: { efectivo: 1800, transferencia: 0, debito: 0, credito: 0, mp: 500 } })
})

test('pagina: más de 1000 pedidos no se cortan', async () => {
  const { db } = falso(base(Array.from({ length: 2345 }, (_, i) => ped(`p${String(i).padStart(5, '0')}`, 10))))
  const r = await procesarCierre(db, pedir('preparar'))
  assert.equal((r.body.totales as Record<string, number>).efectivo, 23450)
})

test('guardar: el servidor decide empresa, operador y totales', async () => {
  const { db, insertados } = falso(base([ped('a', 5000)]))
  const r = await procesarCierre(db, pedir('guardar', {
    declarados: { efectivo: 4900 }, observaciones: '  falta cambio ',
    empresa_id: 'e2', cerrado_por: 'otro', totales_sistema: { efectivo: 1 },
  }))
  assert.equal(r.status, 200)
  assert.equal(insertados[0].empresa_id, 'e1')
  assert.equal(insertados[0].cerrado_por, 'Marina')
  assert.equal(insertados[0].diferencia, -100)
  assert.equal(insertados[0].observaciones, 'falta cambio')
  assert.equal((insertados[0].totales_sistema as Record<string, number>).efectivo, 5000)
})

test('guardar: rechaza montos o métodos inválidos', async () => {
  const { db, insertados } = falso(base())
  for (const declarados of [{}, { cheque: 1 }, { efectivo: '100' }, { efectivo: NaN }, null]) {
    assert.equal((await procesarCierre(db, pedir('guardar', { declarados }))).status, 400)
  }
  assert.equal(insertados.length, 0)
})
