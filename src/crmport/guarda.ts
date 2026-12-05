/**
 * guarda.ts — GUARDA DE DESPLIEGUE / CRM_PORT_MODE (enmienda E-10, 2026-12-05).
 *
 * Matriz de ARRANQUE que falla rápido: antes de construir NINGÚN adaptador,
 * el servidor y el worker de 2B validan la combinación (DESPLEGUE ×
 * CRM_PORT_MODE × URL del dueño). Una combinación inválida NO arranca —
 * jamás un modo silencioso (misma regla de la casa que la fábrica del
 * CrmPort, D-041).
 *
 * MATRIZ (fila a fila, una prueba por fila con proceso hijo):
 *
 * | DESPLIEGUE              | CRM_PORT_MODE    | WHATSPOWER_CRM_URL | Resultado |
 * |-------------------------|------------------|--------------------|-----------|
 * | (sin fijar)             | cualquiera válida| —                  | OK — comportamiento histórico byte a byte (el standalone de siempre NO cambia; la fábrica sigue lanzando con un modo desconocido) |
 * | standalone              | albra (o sin fijar) | —               | OK — 2B vendido solo |
 * | standalone              | whatspower-crm   | —                  | ERROR — un standalone no apunta a un CRM dueño |
 * | producto-3-niveles      | albra            | —                  | ERROR — el producto de 3 niveles exige el consentimiento/bajas/candados en el dueño (E-2/H-04) |
 * | producto-3-niveles      | whatspower-crm   | ausente            | ERROR — sin URL del dueño no se puede verificar a nadie |
 * | producto-3-niveles      | whatspower-crm   | presente           | OK — el fail-closed por contrato queda para el despacho (la guarda NO hace sondas de red) |
 * | (valor desconocido)     | —                | —                  | ERROR — valor de DESPLIEGUE inválido |
 *
 * `modeVerified` en /api/health significa: esta instancia ejecutó la guarda
 * al arrancar y su fila de la matriz es válida (config completa y coherente).
 * NO es una sonda de red: la única vía de apagado por falta del dueño sigue
 * siendo el fallo explícito del contrato con su health-check (ADR-001 §1),
 * nunca un flag de despliegue.
 */
import { modoCrmPortDeEntorno } from './fabrica.ts'

export type Despliegue = 'standalone' | 'producto-3-niveles'

export interface DespliegueVerificado {
  /** Valor de DESPLIEGUE; null = sin fijar (comportamiento histórico, sin exigencias nuevas). */
  despliegue: Despliegue | null
  crmPortMode: 'albra' | 'whatspower-crm'
  /** true = la guarda corrió al arranque y su fila de la matriz es válida. */
  modeVerified: boolean
}

export function verificarDespliegue(env: NodeJS.ProcessEnv = process.env): DespliegueVerificado {
  const crudo = env.DESPLIEGUE?.trim()
  const despliegue = crudo === undefined || crudo === '' ? null : crudo
  if (despliegue !== null && despliegue !== 'standalone' && despliegue !== 'producto-3-niveles') {
    throw new Error(`Matriz de arranque E-10: DESPLIEGUE inválida: "${despliegue}" (valores: standalone | producto-3-niveles)`)
  }
  // La fábrica lanza con un modo desconocido (error de ARRANQUE, ya existente).
  const crmPortMode = modoCrmPortDeEntorno(env)
  if (despliegue === 'standalone' && crmPortMode === 'whatspower-crm') {
    throw new Error('Matriz de arranque E-10: DESPLIEGUE=standalone es incompatible con CRM_PORT_MODE=whatspower-crm — un despliegue standalone no apunta a un CRM dueño (usa DESPLIEGUE=producto-3-niveles o retira DESPLIEGUE)')
  }
  if (despliegue === 'producto-3-niveles') {
    if (crmPortMode !== 'whatspower-crm') {
      throw new Error('Matriz de arranque E-10: DESPLIEGUE=producto-3-niveles exige CRM_PORT_MODE=whatspower-crm — el consentimiento, las bajas y los candados viven en el CRM-WHATSPOWER dueño (E-2/H-04); el modo albra solo es válido standalone')
    }
    if (!env.WHATSPOWER_CRM_URL || !String(env.WHATSPOWER_CRM_URL).trim()) {
      throw new Error('Matriz de arranque E-10: DESPLIEGUE=producto-3-niveles exige WHATSPOWER_CRM_URL (la base del CRM-WHATSPOWER dueño, p. ej. http://127.0.0.1:3000)')
    }
  }
  return { despliegue, crmPortMode, modeVerified: true }
}
