import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ConversationRouter } from '../src/engine/router.ts'
import { MockCrmClient } from '../src/adapters/crm-client.ts'
import type { CrmClientInterface, InboundEvent, TransportSender } from '../src/types.ts'
import { levantarMockCrm, type MockCrmWhatsPower } from './helpers/mock-crm-whatspower.ts'
import { puertoCrmWhatsPowerDeEntorno } from '../src/crmport/fabrica.ts'
import { createDatabase } from '../src/db.ts'
import { runDueSequenceSteps } from '../src/engine/sequence-runner.ts'
import { FlowEngine } from '../src/engine/flow-engine.ts'

/**
 * B2 (D-041, Parte C) — el wiring de 2A con el CrmPort, end to end:
 *  - default (albra): CERO llamadas al CRM-WHATSPOWER (comportamiento histórico intacto).
 *  - whatspower-crm: baja → CRM + espejo local; suprimido (CRM) → ignorado;
 *    CRM caído → fail-closed (`suppression_unavailable` / `skipped_suppression_unavailable`).
 * WhatsApp simulado (transporte de sala limpia): SENT=0 por naturaleza.
 */

class TransporteLimpio implements TransportSender {
  dispatched: Array<{ phone: string; text: string }> = []
  async sendMessage(phone: string, text: string): Promise<{ ok: boolean; messageId?: string }> {
    this.dispatched.push({ phone, text })
    return { ok: true, messageId: `limpio_${this.dispatched.length}` }
  }
}

function evento(orgId: string, eventId: string, phone: string, text: string): InboundEvent {
  return {
    eventId,
    orgId,
    correlationId: `corr_${eventId}`,
    timestamp: new Date().toISOString(),
    channel: 'whatsapp',
    contact: { phone },
    message: { id: `m_${eventId}`, text, type: 'text' },
  }
}

test('T-WIRE-01: el modo albra (default) NO llama al CRM-WHATSPOWER — byte a byte el camino de hoy', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  try {
    const db = createDatabase(':memory:')
    const transport = new TransporteLimpio()
    const router = new ConversationRouter(db, transport, new MockCrmClient() as unknown as CrmClientInterface)
    assert.equal(router.getCrmPort(), undefined, 'modo albra no construye puerto')
    const res = await router.processInbound(evento('org_alpha', 'evt_a1', '573100000001', 'hola'))
    assert.equal(res.handled, true)
    assert.equal(crm.peticiones.length, 0, 'el modo albra jamás consulta al dueño por HTTP')
  } finally { await crm.cerrar() }
})

test('T-WIRE-02: whatspower-crm — la palabra clave de baja llega al CRM y al espejo local', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha' })
  try {
    const db = createDatabase(':memory:')
    const transport = new TransporteLimpio()
    const puerto = puertoCrmWhatsPowerDeEntorno({
      env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
    })
    const router = new ConversationRouter(db, transport, new MockCrmClient() as unknown as CrmClientInterface, puerto)
    const res = await router.processInbound(evento('org_alpha', 'evt_b1', '573100000001', 'baja'))
    assert.equal(res.actionTaken, 'suppression_opt_out')
    // el dueño quedó informado (POST supresión con motivo baja)
    assert.equal(crm.contar('POST', '/api/bot/supresion'), 1)
    const post = crm.peticiones.find((p) => p.método === 'POST' && p.ruta.startsWith('/api/bot/supresion'))
    assert.equal(post?.cuerpo?.motivo, 'baja')
    // y el espejo local también (E-8: los espejos viven durante la transición)
    const espejo = db.prepare('SELECT phone FROM suppression_list WHERE organization_id = ? AND phone = ?').get('org_alpha', '573100000001')
    assert.ok(espejo, 'el espejo local quedó escrito: una baja jamás se pierde')
    // despedida enviada (la baja local se honra aunque el CRM tarde)
    assert.equal(transport.dispatched.length, 1)
  } finally { await crm.cerrar() }
})

test('T-WIRE-03: whatspower-crm — contacto suprimido SEGÚN EL CRM → ignorado (el espejo local solo acota)', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', estadoContacto: { consentido: true, suprimido: true, contactable: false } })
  try {
    const db = createDatabase(':memory:')
    const transport = new TransporteLimpio()
    const puerto = puertoCrmWhatsPowerDeEntorno({
      env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
    })
    const router = new ConversationRouter(db, transport, new MockCrmClient() as unknown as CrmClientInterface, puerto)
    const res = await router.processInbound(evento('org_alpha', 'evt_c1', '573100000002', 'hola'))
    assert.equal(res.actionTaken, 'ignored')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento'), 1)
  } finally { await crm.cerrar() }
})

test('T-WIRE-04: whatspower-crm — CRM caído → fail-closed: suppression_unavailable y NADA se envía', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', caida: true })
  try {
    const db = createDatabase(':memory:')
    const transport = new TransporteLimpio()
    const puerto = puertoCrmWhatsPowerDeEntorno({
      env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
    })
    const router = new ConversationRouter(db, transport, new MockCrmClient() as unknown as CrmClientInterface, puerto)
    const res = await router.processInbound(evento('org_alpha', 'evt_d1', '573100000003', 'hola'))
    // la propiedad NUEVA del ADR (E-2/H-07): el dueño no responde → no se envía
    assert.equal(res.actionTaken, 'suppression_unavailable')
    assert.equal(transport.dispatched.length, 0)
    // y un reintento de red tras otro: 2 intentos por operación (único reintento)
    assert.ok(crm.contar('GET', '/api/bot/consentimiento') >= 1)
  } finally { await crm.cerrar() }
})

test('T-WIRE-05: runners — CRM caído → skipped_suppression_unavailable (fail-closed de despacho diferido)', async () => {
  const crm = await levantarMockCrm({ organizationId: 'org_alpha', caida: true })
  try {
    const db = createDatabase(':memory:')
    const engine = new FlowEngine(db)
    const orgId = 'org_alpha'
    // la secuencia DEBE existir en la org (4.B) y estar activa para que el
    // trabajo vencido la vea
    engine.saveSequence(orgId, {
      id: 'seq_x',
      name: 'Seq B2',
      isActive: true,
      steps: [{ id: 'paso_1', stepOrder: 1, delayMinutes: 0, messageText: 'Hola del flujo' }],
    })
    engine.enrollContactInSequence(orgId, '573100000004', 'seq_x')
    const transporte = new TransporteLimpio()
    const puerto = puertoCrmWhatsPowerDeEntorno({
      env: { CRM_PORT_MODE: 'whatspower-crm', WHATSPOWER_CRM_URL: crm.url, WHATSPOWER_CRM_BOT_API_KEY: 'k'.repeat(20) },
    })
    const { SupresionPorCrmPort } = await import('../src/crmport/capa-supresion.ts')
    const { SuppressionStore } = await import('../src/suppression/suppression-store.ts')
    const { ConsentStore } = await import('../src/safety/consent-store.ts')
    const local = new SuppressionStore(db, new ConsentStore(db))
    const capa = new SupresionPorCrmPort(puerto, local)
    const resumen = await runDueSequenceSteps({
      engine,
      transport: transporte,
      suppression: capa,
      now: Date.now() + 86_400_000,
      limit: 10,
      log: () => {},
    })
    assert.equal(resumen.inspected >= 1, true, 'hay trabajo vencido inspeccionado')
    const paso = resumen.results.find((r) => r.phone === '573100000004')
    assert.ok(paso, 'el paso del contacto aparece en el resumen')
    assert.equal((paso as { state?: string }).state, 'skipped_suppression_unavailable')
    assert.equal(transporte.dispatched.length, 0, 'nada se despachó con el dueño caído')
  } finally { await crm.cerrar() }
})
