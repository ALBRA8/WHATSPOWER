import { AdaptadorAlbra, type PiezasAlbra } from './adaptador-albra.ts'
import { CrmWhatsPowerPort, type CrmWhatsPowerConfig } from './adaptador-crm-whatspower.ts'
import type { CrmPort, CrmPortMode } from './tipos.ts'

/**
 * Fábrica del CrmPort (Parte C, D-041). Selección POR ENTORNO, estilo de la
 * casa (como TRANSPORT en server.ts): nada de contenedores DI.
 *
 * - `CRM_PORT_MODE=albra` (DEFAULT, y cualquier valor no fijado): el camino
 *   de siempre, byte a byte el comportamiento histórico.
 * - `CRM_PORT_MODE=whatspower-crm`: HTTP contra la dueña (B1). Exige
 *   `WHATSPOWER_CRM_URL` y una llave de bot por organización
 *   (`WHATSPOWER_CRM_BOT_API_KEYS="orgId:llave,..."` con fallback a
 *   `WHATSPOWER_CRM_BOT_API_KEY` para mono-organización — el patrón de
 *   HttpCrmClient.resolveApiKey: una credencial de una org NUNCA se usa para
 *   otra). Un modo desconocido es un error de arranque (fail-fast, igual que
 *   productionConfigProblems) — nunca un modo silencioso.
 *
 * Las variables se leen del objeto `env` inyectable (mismo estilo que
 * `productionConfigProblems(env)`) para que las pruebas no ensucien process.env.
 */
export function modoCrmPortDeEntorno(env: NodeJS.ProcessEnv = process.env): CrmPortMode {
  const modo = env.CRM_PORT_MODE
  if (modo === undefined || modo === '' || modo === 'albra') return 'albra'
  if (modo === 'whatspower-crm') return 'whatspower-crm'
  throw new Error(`CRM_PORT_MODE inválida: "${modo}" (valores: albra | whatspower-crm)`)
}

export interface OpcionesEntornoCrmPort {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  cacheTtlMs?: number
  fetchImpl?: typeof fetch
}

/**
 * El puerto `whatspower-crm` a partir del entorno. Lanza si falta la URL —
 * es un error de ARRANQUE, no de ejecución: mejor no subir que subir sin
 * poder verificar al dueño.
 */
export function puertoCrmWhatsPowerDeEntorno(opciones: OpcionesEntornoCrmPort = {}): CrmWhatsPowerPort {
  const env = opciones.env ?? process.env
  const baseUrl = env.WHATSPOWER_CRM_URL
  if (!baseUrl) {
    throw new Error('CRM_PORT_MODE=whatspower-crm exige WHATSPOWER_CRM_URL (la base del CRM-WHATSPOWER, p. ej. http://127.0.0.1:3000)')
  }
  const porOrg = new Map<string, string>()
  const crudo = env.WHATSPOWER_CRM_BOT_API_KEYS || ''
  for (const par of crudo.split(',')) {
    const recortado = par.trim()
    if (!recortado) continue
    const idx = recortado.indexOf(':')
    if (idx <= 0) continue
    porOrg.set(recortado.slice(0, idx).trim(), recortado.slice(idx + 1).trim())
  }
  const single = env.WHATSPOWER_CRM_BOT_API_KEY || null
  const config: CrmWhatsPowerConfig = {
    baseUrl,
    credencialPorOrg: (orgId) => {
      const propia = porOrg.get(orgId)
      if (propia) return propia
      // Hay mapa multi-org y esta org NO tiene clave: NUNCA usar la de otra.
      if (porOrg.size > 0) return null
      return single
    },
    ...(opciones.timeoutMs !== undefined ? { timeoutMs: opciones.timeoutMs } : {}),
    // TTL de la caché fail-closed por env (acotado 5..60 s por el adaptador):
    // útil para laboratorio/E2E; producción usa el default de 30 s.
    ...(opciones.cacheTtlMs !== undefined
      ? { cacheTtlMs: opciones.cacheTtlMs }
      : env.WHATSPOWER_CRM_CACHE_TTL_MS
        ? { cacheTtlMs: Number(env.WHATSPOWER_CRM_CACHE_TTL_MS) }
        : {}),
    ...(opciones.fetchImpl ? { fetchImpl: opciones.fetchImpl } : {}),
  }
  return new CrmWhatsPowerPort(config)
}

/**
 * El puerto para 2A: en modo albra envuelve las tiendas locales (sin cambios
 * de comportamiento); en whatspower-crm devuelve el adaptador HTTP.
 */
export function crearCrmPort(
  piezasAlbra: PiezasAlbra,
  opciones: OpcionesEntornoCrmPort = {}
): CrmPort {
  const modo = modoCrmPortDeEntorno(opciones.env ?? process.env)
  if (modo === 'albra') return new AdaptadorAlbra(piezasAlbra)
  return puertoCrmWhatsPowerDeEntorno(opciones)
}
