/**
 * CrmPort (Parte C del ADR-001, Fase B2 — D-041).
 *
 * El puerto ÚNICO por el que 2A lee y escribe en la DUEÑA de las capacidades
 * de consentimiento, bajas/supresión y candados: el CRM-WHATSPOWER (desde la
 * Fase B1, D-040). Dos adaptadores:
 *
 *  - `albra` — el camino de siempre (tiendas locales SQLite), SIN CAMBIOS de
 *    comportamiento. Es el DEFAULT: nada se corta «de golpe» (E-8/H-05: los
 *    espejos locales quedan vivos mientras dura la transición).
 *  - `whatspower-crm` — HTTP contra las superficies B1 del CRM
 *    (`/api/bot/{consentimiento,supresion,lock}`), con caché fail-closed
 *    (TTL ≤ 60 s) y verificación de organización en cada respuesta
 *    (TENANT_UNVERIFIED / TENANT_MISMATCH, el mismo contrato que ya aplican
 *    HttpCrmClient y Http2ALockChecker).
 *
 * Regla inviolable del ADR-001: si el CRM no responde, NO SE ENVÍA. Todo
 * resultado del puerto es un RESULTADO (nunca una excepción de red): quien
 * consume decide con `failClosed`. Las únicas excepciones son de CONTRATO
 * local (falta de credencial de la organización) y también llegan como
 * resultado fail-closed.
 */

/** El adaptador activo. `albra` es el default histórico. */
export type CrmPortMode = 'albra' | 'whatspower-crm'

export const CANAL_DEFAULT = 'whatsapp'
export type Canal = 'whatsapp' | 'instagram' | 'messenger' | 'tiktok'

/** Estado de un contacto según la DUEÑA (consentimiento × supresión). */
export interface EstadoContacto {
  /** `true` solo con decisión positiva vigente; `null` = el negocio aún no decidió (silencio NO es consentimiento). */
  consentido: boolean | null
  suprimido: boolean
  /** LA palabra de la condición de envío: `consentido === true && !suprimido`. */
  contactable: boolean
  /** true = el CRM no respondió (o la respuesta no se pudo verificar): NO ENVIAR. */
  failClosed?: boolean
  error?: string
  /** true = fallo de contrato/credencial (auditable distinto de una denegación legítima). */
  contractError?: boolean
}

export interface DecisionEscritura {
  fuente?: string
  nota?: string
}

export interface ResultadoEscritura {
  ok: boolean
  estado?: EstadoContacto
  error?: string
  failClosed?: boolean
  contractError?: boolean
}

/** Estado vivo de un candado de conversación (lease) según la DUEÑA. */
export interface EstadoCandado {
  locked: boolean
  holder: string | null
  leaseUntil: string | null
  /** `null` cuando se consultó por contacto y éste no tiene conversación (no puede haber candado — respuesta definida, no error). */
  conversationId: string | null
  failClosed?: boolean
  error?: string
  contractError?: boolean
}

export interface AdquisicionCandado {
  /** true = adquirido o renovado por `holder`; false = OTRO holder lo retiene (fail-closed de negocio: no enviar por ese hilo). */
  ok: boolean
  holder?: string
  leaseUntil?: string
  renovado?: boolean
  /** true = el CRM no respondió: el estado del hilo es DESCONOCIDO → no enviar. */
  failClosed?: boolean
  error?: string
  contractError?: boolean
}

export interface LiberacionCandado {
  ok: boolean
  holder?: string
  leaseUntil?: string
  failClosed?: boolean
  error?: string
  contractError?: boolean
}

/**
 * El puerto. Todas las operaciones son async y devuelven resultados; la
 * selección de adaptador es por entorno (fabrica.ts) y el default es `albra`.
 */
export interface CrmPort {
  readonly modo: CrmPortMode
  consultarContacto(orgId: string, contacto: string, canal?: Canal): Promise<EstadoContacto>
  fijarConsentimiento(
    orgId: string,
    contacto: string,
    consentido: boolean,
    decision?: DecisionEscritura
  ): Promise<ResultadoEscritura>
  suprimir(orgId: string, contacto: string, motivo: string, decision?: DecisionEscritura): Promise<ResultadoEscritura>
  quitarSupresion(orgId: string, contacto: string): Promise<ResultadoEscritura>
  consultarCandado(orgId: string, conversationId: string): Promise<EstadoCandado>
  consultarCandadoPorContacto(orgId: string, contacto: string): Promise<EstadoCandado>
  adquirirCandado(
    orgId: string,
    conversationId: string,
    holder: string,
    ttlSegundos?: number
  ): Promise<AdquisicionCandado>
  liberarCandado(orgId: string, conversationId: string, holder: string): Promise<LiberacionCandado>
}

/**
 * La capa de supresión que consumen el router, los runners y el panel de 2A.
 * La tienda local la satisface tal cual (métodos sync); el shim del modo
 * `whatspower-crm` la satisface con lectura CRM (async) — por eso los
 * consumidores usan `await` (inocuo para la tienda local).
 */
export interface CapaSupresion {
  isOptOutKeyword(text: string): boolean
  isSuppressed(orgId: string, phone: string): boolean | Promise<boolean>
  addSuppression(orgId: string, phone: string, reason: string): unknown | Promise<unknown>
  removeSuppression(orgId: string, phone: string): unknown | Promise<unknown>
}

/** La lectura del dueño único falló (CRM caído o contrato roto): NO ENVIAR. */
export class SupresionNoDisponible extends Error {
  contractError: boolean
  constructor(message: string, contractError = false) {
    super(message)
    this.name = 'SupresionNoDisponible'
    this.contractError = contractError
  }
}
