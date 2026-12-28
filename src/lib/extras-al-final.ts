// Productos marcados «Ofrecer al final»: se muestran junto a los accesorios, pero al elegirlos entran al pedido
// como un producto normal (con su presentación), así descuentan stock igual que si se vendieran desde el catálogo.

type Prod = { id: string; nombre: string; imagen_url?: string | null; agotado?: boolean; ofrecer_al_final?: boolean }
type Pres = { id: string; nombre: string; precio: number; producto_id: string; imagen_url?: string | null; permite_opciones?: boolean; opciones_min?: number }

export interface ExtraAlFinal {
  id: string; nombre: string; emoji: string | null; imagen_url: string | null; precio_adicional: number; grupo_id: string
  presentacion_id: string; nombre_producto: string; nombre_presentacion: string
}

export function extrasAlFinal(cat: { productos?: unknown; presentaciones?: unknown }): ExtraAlFinal[] {
  const productos = ((cat.productos ?? []) as Prod[]).filter(p => p.ofrecer_al_final === true && !p.agotado)
  const presentaciones = (cat.presentaciones ?? []) as Pres[]
  return productos.flatMap(prod => {
    const suyas = presentaciones.filter(x => x.producto_id === prod.id)
    // Las que obligan a elegir sabores no se pueden ofrecer con un solo toque
    return suyas.filter(x => !(x.permite_opciones && (x.opciones_min ?? 0) > 0)).map(x => ({
      id: x.id, nombre: suyas.length > 1 ? `${prod.nombre} · ${x.nombre}` : prod.nombre, emoji: null,
      imagen_url: x.imagen_url || prod.imagen_url || null, precio_adicional: Number(x.precio), grupo_id: '',
      presentacion_id: x.id, nombre_producto: prod.nombre, nombre_presentacion: x.nombre,
    }))
  })
}
