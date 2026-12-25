// El comprobante se sigue subiendo como IMAGEN (decisión CTO 20/11). Muchas apps de banco no dejan capturar pantalla y solo comparten
// PDF: acá, en el celular del cliente, se convierte la PRIMERA hoja a JPG. El PDF nunca sale del teléfono.
// pdf.js se carga recién cuando alguien elige un PDF.

export const MENSAJE_PDF_ILEGIBLE = 'No pudimos leer el PDF. Abrilo, sacale una captura de pantalla y subí esa imagen.'

const LADO_MAX = 2000      // píxeles: nítido para leer el comprobante y liviano para subir
const ANCHO_OBJETIVO = 1240
const ESPERA_MAX_MS = 30_000

export async function esPdf(f: Blob): Promise<boolean> {
  try { return new TextDecoder().decode(await f.slice(0, 5).arrayBuffer()) === '%PDF-' } catch { return false }
}

async function convertir(f: Blob): Promise<File> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')   // build "legacy": anda también en celulares viejos
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString()
  const tarea = pdfjs.getDocument({ data: new Uint8Array(await f.arrayBuffer()), isEvalSupported: false })
  try {
    const hoja = await (await tarea.promise).getPage(1)
    const base = hoja.getViewport({ scale: 1 })
    const escala = Math.min(ANCHO_OBJETIVO / base.width, LADO_MAX / Math.max(base.width, base.height))
    const viewport = hoja.getViewport({ scale: escala })
    const lienzo = document.createElement('canvas')
    lienzo.width = Math.ceil(viewport.width); lienzo.height = Math.ceil(viewport.height)
    const ctx = lienzo.getContext('2d')
    if (!ctx) throw new Error('sin canvas')
    await hoja.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise
    const jpg = await new Promise<Blob | null>(res => lienzo.toBlob(res, 'image/jpeg', 0.85))
    if (!jpg) throw new Error('sin imagen')
    return new File([jpg], 'comprobante.jpg', { type: 'image/jpeg' })
  } finally { void tarea.destroy() }
}

export async function pdfAImagen(f: Blob): Promise<File> {
  let reloj: ReturnType<typeof setTimeout> | undefined
  const limite = new Promise<never>((_, rechazar) => { reloj = setTimeout(() => rechazar(new Error('PDF: demoró demasiado')), ESPERA_MAX_MS) })
  try { return await Promise.race([convertir(f), limite]) } finally { clearTimeout(reloj) }
}
