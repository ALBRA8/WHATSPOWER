import type { SuppressionStore } from '../suppression/suppression-store.ts'
import type { CapaSupresion, CrmPort } from './tipos.ts'
import { SupresionNoDisponible } from './tipos.ts'

/**
 * La capa de supresión del modo `whatspower-crm` (Parte C, D-041): la que
 * consumen las COMPUERTAS de envío de 2A (router, runners, panel) cuando el
 * dueño único de las bajas es el CRM.
 *
 * Reglas congeladas:
 *
 *  1. LECTURA = el CRM manda, el espejo local SOLO ACOTA. `suprimido` es
 *     `crm.suprimido || local.isSuppressed(...)`: el espejo puede restringir
 *     más, jamás autorizar (E-8/H-05: los espejos locales quedan vivos y en
 *     lectura mientras dura la transición).
 *  2. FAIL-CLOSED: si el dueño no responde, la lectura LANZA
 *     `SupresionNoDisponible` y quien envía SKIP — jamás se envía «porque
 *     sí» (ADR-001 §1; es la propiedad nueva E-2/H-07 que nace con esta fase).
 *  3. ESCRITURA = la baja se registra LOCAL SIEMPRE (una petición de baja
 *     jamás se pierde por una red caída) y en el CRM mejor-esfuerzo; el
 *     resultado dice si el CRM quedó sincronizado. La unión del punto 1
 *     protege al contacto aunque la sincronización falle.
 *  4. La palabra clave de baja es lógica LOCAL (evaluar texto no necesita al
 *     dueño).
 */
export class SupresionPorCrmPort implements CapaSupresion {
  private puerto: CrmPort
  private local: SuppressionStore

  constructor(puerto: CrmPort, local: SuppressionStore) {
    this.puerto = puerto
    this.local = local
  }

  isOptOutKeyword(text: string): boolean {
    return this.local.isOptOutKeyword(text)
  }

  async isSuppressed(orgId: string, phone: string): Promise<boolean> {
    const estado = await this.puerto.consultarContacto(orgId, phone)
    if (estado.failClosed) {
      throw new SupresionNoDisponible(
        `el dueño del consentimiento no respondió: ${estado.error || 'fail-closed'}`,
        estado.contractError === true
      )
    }
    // Unión conservadora: el espejo local solo puede sumar, nunca autorizar.
    return estado.suprimido || this.local.isSuppressed(orgId, phone)
  }

  async addSuppression(orgId: string, phone: string, reason: string): Promise<{ crmSincronizado: boolean }> {
    // LOCAL SIEMPRE — una baja jamás se pierde (además revoca el consentimiento
    // local, el comportamiento histórico de SuppressionStore).
    this.local.addSuppression(orgId, phone, reason)
    const motivo = esBajaVoluntaria(reason) ? 'baja' : 'supresion'
    const r = await this.puerto.suprimir(orgId, phone, motivo, { fuente: '2a', nota: reason.slice(0, 1000) })
    if (!r.ok) {
      console.warn(`[crmport] baja de ${orgId} no sincronizada con el CRM (el espejo local la protege): ${r.error}`)
    }
    return { crmSincronizado: r.ok }
  }

  async removeSuppression(orgId: string, phone: string): Promise<{ crmSincronizado: boolean }> {
    this.local.removeSuppression(orgId, phone)
    const r = await this.puerto.quitarSupresion(orgId, phone)
    if (!r.ok) {
      console.warn(`[crmport] reactivación de ${orgId} no sincronizada con el CRM (el espejo local quedó limpia): ${r.error}`)
    }
    return { crmSincronizado: r.ok }
  }
}

/** ¿La razón corresponde a una baja voluntaria del contacto (y no una administrativa)? */
function esBajaVoluntaria(reason: string): boolean {
  const r = reason.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  return r.includes('baja') || r.includes('opt-out') || r.includes('opt_out') || r.includes('voluntaria')
}
