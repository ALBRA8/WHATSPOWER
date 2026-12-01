import type {
  AdquisicionCandado,
  Canal,
  CrmPort,
  CrmPortMode,
  DecisionEscritura,
  EstadoCandado,
  EstadoContacto,
  LiberacionCandado,
  ResultadoEscritura,
} from './tipos.ts'

/**
 * Adaptador `whatspower-crm` (Parte C, D-041): el CrmPort por HTTP contra el
 * CRM-WHATSPOWER (dueño único del consentimiento, las bajas y los candados
 * desde la Fase B1, D-040).
 *
 * Contrato que esta implementación congela:
 *
 *  1. Credencial POR ORGANIZACIÓN (`WHATSPOWER_CRM_BOT_API_KEYS`), con la
 *     misma regla de HttpCrmClient: si hay mapa multi-org y la org no tiene
 *     clave, NO se usa la de otra (TENANT_CREDENTIAL_MISSING → fail-closed
 *     sin siquiera llamar a la red).
 *  2. La respuesta DEL CRM DEBE confirmar la organización (campo
 *     `organizationId`, añadido en B2): sin eco → TENANT_UNVERIFIED; eco
 *     distinto → TENANT_MISMATCH. Ambos son fail-closed: jamás se acepta una
 *     lectura/escritura no verificada.
 *  3. Fail-closed ante todo lo no-verificable: 503/5xx, timeout, red caída o
 *     respuesta no-JSON → `failClosed:true` (NO ENVIAR). Un 409 `lock_held`
 *     NO es un error: es la respuesta legítima «otro holder retiene el hilo».
 *  4. UN reintento único SOLO ante fallo de red/timeout — todas las
 *     operaciones del puerto son idempotentes (lecturas; upserts de
 *     consentimiento/supresión; acquire de candado con el mismo holder = renovación),
 *     así que un reintento no duplica efectos. NUNCA se reintenta un 4xx/5xx
 *     ni se reintenta ciegamente (regla heredada del ADR).
 *  5. Caché fail-closed SOLO de estados que BLOQUEAN, TTL acotado 5..60 s
 *     (default 30 s). Enmienda de la revisión de integración (previa a
 *     B3/B4) sobre D-041: la versión anterior decía «SOLO acota hacia
 *     abajo» y era FALSO — cachear `contactable:true` 30 s escondía una
 *     baja registrada en el dueño por CUALQUIER otra vía (panel del CRM,
 *     otra integración, llamada) hasta que venciera el TTL. La regla
 *     corregida: un estado que AUTORIZA (`contactable:true`, `locked:false`)
 *     JAMÁS se cachea — la lectura que autoriza siempre es fresca al dueño,
 *     así que la baja o el candado tomado en el dueño bloquean el SIGUIENTE
 *     envío SIN esperar el TTL. La caché solo retiene estados que BLOQUEAN:
 *     puede RETARDAR un envío (un bloqueo servido de caché, hasta TTL — p.
 *     ej. una reactivación tarda en verse), jamás autorizar uno prohibido.
 *     Vencida la entrada se re-consulta; si la re-consulta falla, se responde
 *     fail-closed (jamás se sirve una entrada vencida para autorizar). Los
 *     errores NUNCA se cachean y las escrituras invalidan la llave tocada.
 *  6. Sin datos personales en logs: los errores citan la operación y la
 *     organización, no el contacto.
 */
export interface CrmWhatsPowerConfig {
  baseUrl: string
  /** orgId → llave de bot del CRM (D-035: `BOT_API_KEY_<ORG>`). */
  credencialPorOrg: (orgId: string) => string | null
  timeoutMs?: number
  cacheTtlMs?: number
  fetchImpl?: typeof fetch
  /** Reloj inyectable para pruebas de caché (ms). */
  ahora?: () => number
}

export const TIMEOUT_DEFAULT_MS = 2000
export const CACHE_TTL_DEFAULT_MS = 30_000
export const CACHE_TTL_MIN_MS = 5_000
/** El ADR-001 la acota: «caché local de corta vida (TTL ≤ 60 s)». */
export const CACHE_TTL_MAX_MS = 60_000
/** Único reintento, solo por fallo de red; pausa breve y fija. */
const RETRY_PAUSA_MS = 250

export class CrmWhatsPowerPort implements CrmPort {
  readonly modo: CrmPortMode = 'whatspower-crm'
  private baseUrl: string
  private credencialPorOrg: (orgId: string) => string | null
  private timeoutMs: number
  private cacheTtlMs: number
  private fetchImpl: typeof fetch
  private ahora: () => number
  /** Llave: `${org}\u0000${canal}\u0000${contacto}` → estado verificada + vencimiento. */
  private cacheContacto = new Map<string, { estado: EstadoContacto; vence: number }>()
  /** Llave: `${org}\u0000lock\u0000${conversationId | contacto}` → estado verificada + vencimiento. */
  private cacheCandado = new Map<string, { estado: EstadoCandado; vence: number }>()

  constructor(config: CrmWhatsPowerConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, '')
    this.credencialPorOrg = config.credencialPorOrg
    this.timeoutMs = config.timeoutMs ?? TIMEOUT_DEFAULT_MS
    this.cacheTtlMs = Math.min(CACHE_TTL_MAX_MS, Math.max(CACHE_TTL_MIN_MS, config.cacheTtlMs ?? CACHE_TTL_DEFAULT_MS))
    this.fetchImpl = config.fetchImpl ?? fetch
    this.ahora = config.ahora ?? (() => Date.now())
  }

  /** TTL real de la caché (acotado — visible para pruebas y doctor). */
  get ttlCachéMs(): number {
    return this.cacheTtlMs
  }

  invalidarCachéContacto(orgId: string, contacto: string, canal = 'whatsapp'): void {
    this.cacheContacto.delete(`${orgId}\u0000${canal}\u0000${contacto}`)
    this.cacheContacto.delete(`${orgId}\u0000whatsapp\u0000${contacto}`)
  }

  invalidarCachéCandado(orgId: string, llave: string): void {
    this.cacheCandado.delete(`${orgId}\u0000lock\u0000${llave}`)
  }

  // ─────────────────────────────── HTTP ───────────────────────────────

  private async pedir(
    orgId: string,
    metodo: 'GET' | 'POST' | 'DELETE',
    ruta: string,
    body?: unknown
  ): Promise<
    | { clase: 'verificada'; status: number; data: Record<string, unknown> }
    | { clase: 'fail_closed'; status: number | null; error: string; contractError: boolean }
    | { clase: 'lock_held'; data: Record<string, unknown> }
  > {
    const apiKey = this.credencialPorOrg(orgId)
    if (!apiKey) {
      return {
        clase: 'fail_closed',
        status: null,
        error: `TENANT_CREDENTIAL_MISSING: sin llave de bot registrada para ${orgId} (configura WHATSPOWER_CRM_BOT_API_KEYS "orgId:llave")`,
        contractError: true,
      }
    }
    const intento = async (): Promise<
      | { clase: 'verificada'; status: number; data: Record<string, unknown> }
      | { clase: 'fail_closed'; status: number | null; error: string; contractError: boolean }
      | { clase: 'lock_held'; data: Record<string, unknown> }
      | { clase: 'red'; msg: string }
    > => {
      try {
        const res = await this.fetchImpl(`${this.baseUrl}${ruta}`, {
          method: metodo,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            'X-Org-Id': orgId,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(this.timeoutMs),
        })
        const texto = await res.text()
        let data: unknown
        try {
          data = JSON.parse(texto)
        } catch {
          // Respuesta no-JSON: ambigua → se rechaza (jamás se acepta como válida).
          return { clase: 'fail_closed', status: res.status, error: `CRM_RESPUESTA_ILEGIBLE_${res.status}`, contractError: true }
        }
        const obj = (data ?? {}) as Record<string, unknown>
        // VERIFICACIÓN ESTRICTA DEL ECO DE ORGANIZACIÓN (B2: el CRM lo
        // confirma en toda respuesta 200 y en el 409 lock_held).
        if (res.ok || res.status === 409) {
          const eco = typeof obj.organizationId === 'string' ? obj.organizationId : null
          if (!eco) {
            return {
              clase: 'fail_closed',
              status: res.status,
              error: 'TENANT_UNVERIFIED: el CRM no confirmó la organización en la respuesta',
              contractError: true,
            }
          }
          if (eco !== orgId) {
            return {
              clase: 'fail_closed',
              status: res.status,
              error: `TENANT_MISMATCH: el CRM respondió para ${eco}, se consultó ${orgId}`,
              contractError: true,
            }
          }
        }
        if (res.status === 409) {
          // lock_held verificado (el eco de organización ya se comprobó arriba):
          // NO es un error — es la respuesta legítima «otro holder retiene».
          return { clase: 'lock_held', data: obj }
        }
        if (!res.ok) {
          const detalle = typeof obj?.error === 'object' && obj.error
            ? String((obj.error as Record<string, unknown>).code ?? 'error')
            : typeof obj?.error === 'string'
              ? obj.error
              : `HTTP_${res.status}`
          // 5xx = el dueño no puede responder (fail-closed); 4xx = contrato/config
          // (fail-closed auditable). Ninguno es una respuesta definitiva.
          const contractError = res.status < 500 && res.status !== 409
          return { clase: 'fail_closed', status: res.status, error: `CRM_${res.status}_${detalle}`, contractError }
        }
        return { clase: 'verificada', status: res.status, data: obj }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        return { clase: 'red', msg }
      }
    }

    const primero = await intento()
    if (primero.clase !== 'red') return primero
    // Único reintento ante fallo de red (todas las operaciones son idempotentes).
    await new Promise((r) => setTimeout(r, RETRY_PAUSA_MS))
    const segundo = await intento()
    if (segundo.clase !== 'red') return segundo
    return {
      clase: 'fail_closed',
      status: null,
      error: `CRM_INALCANZABLE: ${'msg' in segundo ? segundo.msg : 'network error'}`,
      contractError: false,
    }
  }

  /**
   * Normaliza cualquier respuesta NO verificable a fail-closed. El 409 es la
   * respuesta legítima de los candados — las operaciones de contacto/consulta
   * jamás deberían verlo; si llegara, fail-closed defensivo (no se interpreta).
   */
  private falloDe(r: { clase: 'fail_closed'; status: number | null; error: string; contractError: boolean } | { clase: 'lock_held'; data: Record<string, unknown> }): { failClosed: true; error: string; contractError: boolean } {
    if (r.clase === 'lock_held') {
      return { failClosed: true, error: 'CRM_409_inesperado_para_esta_operacion', contractError: false }
    }
    return { failClosed: true, error: r.error, contractError: r.contractError }
  }

  // ─────────────────────── contacto (consentimiento × supresión) ───────────────────────

  async consultarContacto(orgId: string, contacto: string, canal: Canal = 'whatsapp'): Promise<EstadoContacto> {
    const llave = `${orgId}\u0000${canal}\u0000${contacto}`
    const hit = this.cacheContacto.get(llave)
    if (hit && hit.vence > this.ahora()) return hit.estado
    if (hit) this.cacheContacto.delete(llave)

    const r = await this.pedir(orgId, 'GET', `/api/bot/consentimiento?contacto=${encodeURIComponent(contacto)}&channel=${canal}`)
    if (r.clase !== 'verificada') {
      return { consentido: null, suprimido: false, contactable: false, ...this.falloDe(r) }
    }
    const estado: EstadoContacto = {
      consentido: r.data.consentido === true ? true : r.data.consentido === false ? false : null,
      suprimido: r.data.suprimido === true,
      contactable: r.data.contactable === true,
    }
    // Enmienda de la revisión de integración (P3): SOLO se cachea el estado
    // que BLOQUEA. `contactable:true` no entra en la caché: la baja
    // registrada en el dueño por otra vía se ve en la SIGUIENTE lectura,
    // sin esperar el TTL.
    if (!estado.contactable) {
      this.cacheContacto.set(llave, { estado, vence: this.ahora() + this.cacheTtlMs })
    }
    return estado
  }

  async fijarConsentimiento(
    orgId: string,
    contacto: string,
    consentido: boolean,
    decision?: DecisionEscritura,
    canal: Canal = 'whatsapp'
  ): Promise<ResultadoEscritura> {
    const r = await this.pedir(orgId, 'POST', '/api/bot/consentimiento', {
      contacto,
      channel: canal,
      consentido,
      ...(decision?.fuente ? { fuente: decision.fuente.slice(0, 64) } : {}),
      ...(decision?.nota ? { nota: decision.nota.slice(0, 1000) } : {}),
    })
    this.invalidarCachéContacto(orgId, contacto, canal)
    if (r.clase !== 'verificada') {
      return { ok: false, ...this.falloDe(r) }
    }
    return { ok: true, estado: estadoDe(r.data) }
  }

  async suprimir(
    orgId: string,
    contacto: string,
    motivo: string,
    decision?: DecisionEscritura,
    canal: Canal = 'whatsapp'
  ): Promise<ResultadoEscritura> {
    const motivoValido = ['baja', 'queja', 'supresion', 'error'].includes(motivo) ? motivo : 'baja'
    const r = await this.pedir(orgId, 'POST', '/api/bot/supresion', {
      contacto,
      channel: canal,
      motivo: motivoValido,
      ...(decision?.fuente ? { fuente: decision.fuente.slice(0, 64) } : {}),
      ...(decision?.nota ? { nota: decision.nota.slice(0, 1000) } : {}),
    })
    this.invalidarCachéContacto(orgId, contacto, canal)
    if (r.clase !== 'verificada') {
      return { ok: false, ...this.falloDe(r) }
    }
    return { ok: true, estado: estadoDe(r.data) }
  }

  async quitarSupresion(orgId: string, contacto: string, canal: Canal = 'whatsapp'): Promise<ResultadoEscritura> {
    const r = await this.pedir(orgId, 'DELETE', '/api/bot/supresion', { contacto, channel: canal })
    this.invalidarCachéContacto(orgId, contacto, canal)
    if (r.clase !== 'verificada') {
      return { ok: false, ...this.falloDe(r) }
    }
    return { ok: true, estado: estadoDe(r.data) }
  }

  // ─────────────────────────────── candados ───────────────────────────────

  async consultarCandado(orgId: string, conversationId: string): Promise<EstadoCandado> {
    const llave = `${orgId}\u0000lock\u0000${conversationId}`
    const hit = this.cacheCandado.get(llave)
    if (hit && hit.vence > this.ahora()) return hit.estado
    if (hit) this.cacheCandado.delete(llave)
    const r = await this.pedir(orgId, 'GET', `/api/bot/lock?conversationId=${encodeURIComponent(conversationId)}`)
    if (r.clase !== 'verificada') {
      return { locked: false, holder: null, leaseUntil: null, conversationId, ...this.falloDe(r) }
    }
    const estado = estadoCandadoDe(r.data, conversationId)
    // Enmienda P3: solo se cachea el candado ACTIVO (bloquea). Un hilo libre
    // se re-consulta siempre: un candado tomado en el dueño por otro holder
    // es visible en la siguiente lectura, sin esperar el TTL.
    if (estado.locked) {
      this.cacheCandado.set(llave, { estado, vence: this.ahora() + this.cacheTtlMs })
    }
    return estado
  }

  async consultarCandadoPorContacto(orgId: string, contacto: string): Promise<EstadoCandado> {
    const llave = `${orgId}\u0000lock\u0000c:${contacto}`
    const hit = this.cacheCandado.get(llave)
    if (hit && hit.vence > this.ahora()) return hit.estado
    if (hit) this.cacheCandado.delete(llave)
    const r = await this.pedir(orgId, 'GET', `/api/bot/lock?contacto=${encodeURIComponent(contacto)}`)
    if (r.clase !== 'verificada') {
      return {
        locked: false,
        holder: null,
        leaseUntil: null,
        conversationId: null,
        ...this.falloDe(r),
      }
    }
    const estado = estadoCandadoDe(r.data, typeof r.data.conversationId === 'string' ? r.data.conversationId : null)
    // Enmienda P3: igual que consultarCandado — solo se cachea el BLOQUEO.
    if (estado.locked) {
      this.cacheCandado.set(llave, { estado, vence: this.ahora() + this.cacheTtlMs })
    }
    return estado
  }

  async adquirirCandado(
    orgId: string,
    conversationId: string,
    holder: string,
    ttlSegundos?: number
  ): Promise<AdquisicionCandado> {
    // La adquisición NO se cachea: es una escritura atómica del dueño.
    const r = await this.pedir(orgId, 'POST', '/api/bot/lock', {
      conversationId,
      holder: holder.slice(0, 64),
      ...(ttlSegundos === undefined ? {} : { ttlSegundos }),
    })
    this.invalidarCachéCandado(orgId, conversationId)
    if (r.clase === 'lock_held') {
      // La respuesta legítima del dueño: OTRO holder vivo retiene el hilo.
      return {
        ok: false,
        holder: typeof r.data.holder === 'string' ? r.data.holder : '?',
        leaseUntil: typeof r.data.leaseUntil === 'string' ? r.data.leaseUntil : undefined,
      }
    }
    if (r.clase !== 'verificada') {
      return { ok: false, ...this.falloDe(r) }
    }
    return {
      ok: true,
      holder: typeof r.data.holder === 'string' ? r.data.holder : holder,
      leaseUntil: typeof r.data.leaseUntil === 'string' ? r.data.leaseUntil : undefined,
      renovado: r.data.renovado === true,
    }
  }

  async liberarCandado(orgId: string, conversationId: string, holder: string): Promise<LiberacionCandado> {
    const r = await this.pedir(orgId, 'DELETE', '/api/bot/lock', { conversationId, holder: holder.slice(0, 64) })
    this.invalidarCachéCandado(orgId, conversationId)
    if (r.clase === 'lock_held') {
      return {
        ok: false,
        holder: typeof r.data.holder === 'string' ? r.data.holder : '?',
        leaseUntil: typeof r.data.leaseUntil === 'string' ? r.data.leaseUntil : undefined,
      }
    }
    if (r.clase !== 'verificada') {
      return { ok: false, ...this.falloDe(r) }
    }
    return { ok: true }
  }
}

function estadoDe(data: Record<string, unknown>): EstadoContacto {
  return {
    consentido: data.consentido === true ? true : data.consentido === false ? false : null,
    suprimido: data.suprimido === true,
    contactable: data.contactable === true,
  }
}

function estadoCandadoDe(data: Record<string, unknown>, conversationId: string | null): EstadoCandado {
  return {
    locked: data.locked === true,
    holder: typeof data.holder === 'string' ? data.holder : null,
    leaseUntil: typeof data.leaseUntil === 'string' ? data.leaseUntil : null,
    conversationId,
  }
}
