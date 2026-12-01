import type { ConsentStore } from '../safety/consent-store.ts'
import type { SuppressionStore } from '../suppression/suppression-store.ts'
import type { LockManager } from '../state/lock-manager.ts'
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
import { LOCK_TTL_SECONDS } from '../state/lock-manager.ts'

/**
 * Adaptador `albra` del CrmPort (Parte C, D-041): envuelve las tiendas
 * locales de 2A (ConsentStore, SuppressionStore, LockManager) SIN CAMBIOS de
 * comportamiento — es el DEFAULT y su único trabajo es dar a esas capacidades
 * la forma del puerto, para que el corte a `whatspower-crm` sea una decisión
 * de configuración y no una reescritura.
 *
 * Nota de modelo: en 2A la conversación es (organización, teléfono) — el
 * `conversationId` del puerto se corresponde con el teléfono del contacto.
 * El candado de 2A tiene ESTADO (IN_FLOW_2A / HANDOFF_HUMAN) y TTL fijo de
 * 15 min; el candado del CRM es un lease puro con TTL negociado — el corte
 * completo del candado a la dueña es la Fase B3 (paridad demostrada antes).
 */
export interface PiezasAlbra {
  consentStore: ConsentStore
  suppressionStore: SuppressionStore
  lockManager: LockManager
}

export class AdaptadorAlbra implements CrmPort {
  readonly modo: CrmPortMode = 'albra'
  private consentStore: ConsentStore
  private suppressionStore: SuppressionStore
  private lockManager: LockManager

  constructor(piezas: PiezasAlbra) {
    this.consentStore = piezas.consentStore
    this.suppressionStore = piezas.suppressionStore
    this.lockManager = piezas.lockManager
  }

  async consultarContacto(orgId: string, contacto: string, _canal?: Canal): Promise<EstadoContacto> {
    // Silencio NO es consentimiento: sin registro positivo, null (misma regla
    // fail-closed que la dueña; la tienda local solo guarda ACTIVE/REVOKED).
    const consentido: boolean | null = this.consentStore.hasActiveConsent(orgId, contacto) ? true : null
    const suprimido = this.suppressionStore.isSuppressed(orgId, contacto)
    return { consentido, suprimido, contactable: consentido === true && !suprimido }
  }

  async fijarConsentimiento(
    orgId: string,
    contacto: string,
    consentido: boolean,
    decision?: DecisionEscritura
  ): Promise<ResultadoEscritura> {
    if (!consentido) {
      // Revocación: la tienda local la expresa con revokeConsent.
      const cambio = this.consentStore.revokeConsent(orgId, contacto, decision?.nota || 'Revocación vía CrmPort (albra)', 'crm-port')
      return { ok: cambio, error: cambio ? undefined : 'sin registro de consentimiento activo' }
    }
    this.consentStore.recordConsent({
      organizationId: orgId,
      contactPhone: contacto,
      whoAuthorized: decision?.fuente || 'crm-port',
      channel: 'whatsapp',
      textShown: decision?.nota || '',
      source: 'crm-port',
    })
    return { ok: true, estado: await this.consultarContacto(orgId, contacto) }
  }

  async suprimir(orgId: string, contacto: string, motivo: string, decision?: DecisionEscritura): Promise<ResultadoEscritura> {
    this.suppressionStore.addSuppression(orgId, contacto, decision?.nota || motivo || 'Supresión vía CrmPort (albra)')
    return { ok: true, estado: await this.consultarContacto(orgId, contacto) }
  }

  async quitarSupresion(orgId: string, contacto: string): Promise<ResultadoEscritura> {
    this.suppressionStore.removeSuppression(orgId, contacto)
    return { ok: true, estado: await this.consultarContacto(orgId, contacto) }
  }

  async consultarCandado(orgId: string, conversationId: string): Promise<EstadoCandado> {
    const lock = this.lockManager.getLock(conversationId, orgId)
    return {
      locked: Boolean(lock),
      holder: lock?.correlationId ?? null,
      leaseUntil: lock ? new Date(lock.expiresAt * 1000).toISOString() : null,
      conversationId,
    }
  }

  async consultarCandadoPorContacto(orgId: string, contacto: string): Promise<EstadoCandado> {
    return this.consultarCandado(orgId, contacto)
  }

  async adquirirCandado(orgId: string, conversationId: string, holder: string, ttlSegundos?: number): Promise<AdquisicionCandado> {
    // El TTL del candado de 2A es fijo (LOCK_TTL_SECONDS); el ttlSegundos del
    // puerto se documenta como no negociable en el adaptador albra.
    void ttlSegundos
    const r = this.lockManager.acquireLock(conversationId, orgId, holder)
    if (!r.acquired) {
      return { ok: false, holder: r.state === 'HANDOFF_HUMAN' ? 'asesor-humano' : undefined, error: r.reason }
    }
    return {
      ok: true,
      holder,
      leaseUntil: new Date((Math.floor(Date.now() / 1000) + LOCK_TTL_SECONDS) * 1000).toISOString(),
      renovado: false,
    }
  }

  async liberarCandado(orgId: string, conversationId: string, _holder: string): Promise<LiberacionCandado> {
    // La tienda local libera sin verificar holder (el router es el único
    // productor del lock de su propia conversación); la verificación estricta
    // de holder es propiedad del dueño único (adaptador whatspower-crm).
    this.lockManager.releaseLock(conversationId, orgId)
    return { ok: true }
  }
}
