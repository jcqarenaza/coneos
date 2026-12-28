import test from 'node:test'
import assert from 'node:assert'
import { extrasAlFinal } from '../extras-al-final'
test('solo marcados, sin agotados ni presentaciones que obligan a elegir', () => {
  const r = extrasAlFinal({ productos: [{ id: 'a', nombre: 'Cucurucho x 6', ofrecer_al_final: true }, { id: 'b', nombre: 'Gomitas', ofrecer_al_final: true, agotado: true }, { id: 'c', nombre: 'Pote' }],
    presentaciones: [{ id: '1', nombre: 'Unidad', precio: 4000, producto_id: 'a' }, { id: '2', nombre: 'Unidad', precio: 4000, producto_id: 'b' }, { id: '3', nombre: '1kg', precio: 1, producto_id: 'c' }] })
  assert.deepStrictEqual(r.map(x => [x.presentacion_id, x.nombre, x.nombre_producto, x.nombre_presentacion, x.precio_adicional]), [['1', 'Cucurucho x 6', 'Cucurucho x 6', 'Unidad', 4000]])
})
