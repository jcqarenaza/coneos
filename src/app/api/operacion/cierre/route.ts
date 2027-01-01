import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { procesarCierre } from '@/lib/caja-cierre'

// POST { accion: 'preparar' | 'guardar', device_token, session_id, declarados?, observaciones? }
export async function POST(request: Request) {
  const raw = await request.json().catch(() => null)
  try {
    const db = createAdminClient() as unknown as SupabaseClient
    const r = await procesarCierre(db, raw)
    return NextResponse.json(r.body, { status: r.status })
  } catch (e) {
    console.error('[cierre] error', e instanceof Error ? e.message : 'desconocido')
    return NextResponse.json({ error: 'Error interno' }, { status: 500 })
  }
}
