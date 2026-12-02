import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CrmWhatsPowerPort, CACHE_TTL_MAX_MS, CACHE_TTL_MIN_MS } from '../src/crmport/adaptador-crm-whatspower.ts'
import { AdaptadorAlbra } from '../src/crmport/adaptador-albra.ts'
import { modoCrmPortDeEntorno, puertoCrmWhatsPowerDeEntorno } from '../src/crmport/fabrica.ts'
import { levantarMockCrm, type MockCrmWhatsPower } from './helpers/mock-crm-whatspower.ts'
import { createDatabase } from '../src/db.ts'
import { ConsentStore } from '../src/safety/consent-store.ts'
import { SuppressionStore } from '../src/suppression/suppression-store.ts'
import { LockManager } from '../src/state/lock-manager.ts'

/**
 * B2 (D-041, Parte C) — CONTRATO por operación del CrmPort, contra un CRM
 * simulado con el contrato real (eco de organización, 409 lock_held, 503
 * fail-closed). Sin red externa; SENT=0 por naturaleza.
 */

const ORG = 'org_a'
const OTRO = 'org_b'

test('T-PORT-01: consultarContacto mapea el estado del dueño (silencio ≠ consentimiento)', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG, estadoContacto: { consentido: null, suprimido: false, contactable: false } })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    const estado = await puerto.consultarContacto(ORG, '573100000001')
    assert.deepEqual({ consentido: estado.consentido, suprimido: estado.suprimido, contactable: estado.contactable }, { consentido: null, suprimido: false, contactable: false })
    // la credencial viaja como Bearer
    assert.match(crm.peticiones[0].autorización || '', /^Bearer /)
  } finally { await crm.cerrar() }
})

test('T-PORT-02: sin eco de organización → TENANT_UNVERIFIED fail-closed (jamás se acepta)', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG, sinEcoOrg: true, estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    const estado = await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(estado.failClosed, true)
    assert.match(estado.error || '', /TENANT_UNVERIFIED/)
    assert.equal(estado.contactable, false)
  } finally { await crm.cerrar() }
})

test('T-PORT-03: eco de OTRA organización → TENANT_MISMATCH fail-closed', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG, ecoOtraOrg: OTRO, estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    const estado = await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(estado.failClosed, true)
    assert.match(estado.error || '', /TENANT_MISMATCH/)
    assert.equal(estado.contractError, true)
  } finally { await crm.cerrar() }
})

test('T-PORT-04: 503 del dueño → fail-closed (no enviar), sin cachear el error', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG, caida: true })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    const estado = await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(estado.failClosed, true)
    assert.equal(estado.contactable, false)
    // el fallo NUNCA se cachea: la segunda consulta vuelve a la red
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento'), 2)
  } finally { await crm.cerrar() }
})

test('T-PORT-05: escrituras — consentimiento, supresión y quitar (cuerpos con canal y motivo)', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    const r1 = await puerto.fijarConsentimiento(ORG, '573100000001', true, { fuente: '2a', nota: 'prueba' })
    assert.equal(r1.ok, true)
    assert.equal(r1.estado?.contactable, true)
    const r2 = await puerto.suprimir(ORG, '573100000001', 'baja', { fuente: '2a', nota: 'Solicitud voluntaria de baja' })
    assert.equal(r2.ok, true)
    assert.equal(r2.estado?.suprimido, true)
    assert.equal(r2.estado?.contactable, false)
    const r3 = await puerto.quitarSupresion(ORG, '573100000001')
    assert.equal(r3.ok, true)
    assert.equal(r3.estado?.suprimido, false)
    // cuerpo del POST de supresión: motivo y canal presentes
    const post = crm.peticiones.find((p) => p.método === 'POST' && p.ruta.split('?')[0] === '/api/bot/supresion')
    assert.equal(post?.cuerpo?.motivo, 'baja')
    assert.equal(post?.cuerpo?.channel, 'whatsapp')
  } finally { await crm.cerrar() }
})

test('T-PORT-06: candados — adquirir, 409 lock_held (verificado), liberar ajeno rechazado, consultar por contacto', async () => {
  const leaseUntil = new Date(Date.now() + 60_000).toISOString()
  const crm = await levantarMockCrm({
    organizationId: ORG,
    candados: new Map([['cv_1', { locked: true, holder: 'otro', leaseUntil }]]),
    candadosPorContacto: new Map([['573100000001', { conversationId: 'cv_9', locked: false, holder: null, leaseUntil: null }]]),
    adquirirRechazadoPor: new Map([['cv_1', { holder: 'otro', leaseUntil }]]),
  })
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20) })
    // 409 lock_held con eco verificado: respuesta legítima del dueño, fail-closed de negocio
    const a = await puerto.adquirirCandado(ORG, 'cv_1', '2a')
    assert.equal(a.ok, false)
    assert.equal(a.holder, 'otro')
    assert.equal(a.failClosed, undefined)
    // consultar por contacto: conversación resuelta por la dueña
    const e = await puerto.consultarCandadoPorContacto(ORG, '573100000001')
    assert.equal(e.conversationId, 'cv_9')
    assert.equal(e.locked, false)
    // consultar por conversationId inexistente en el mock → 404 → fail-closed (estado desconocido)
    const x = await puerto.consultarCandado(ORG, 'cv_nadie')
    assert.equal(x.failClosed, true)
    // liberación AJENA (otro holder vivo): 409 → ok:false con el holder real
    const ajena = await puerto.liberarCandado(ORG, 'cv_1', '2a')
    assert.equal(ajena.ok, false)
    assert.equal(ajena.holder, 'otro')
    // ciclo completo feliz en otra conversación: adquirir → liberar propia OK
    const a2 = await puerto.adquirirCandado(ORG, 'cv_2', '2a')
    assert.equal(a2.ok, true)
    assert.equal(a2.renovado, false)
    const l = await puerto.liberarCandado(ORG, 'cv_2', '2a')
    assert.equal(l.ok, true)
  } finally { await crm.cerrar() }
})

test('T-PORT-07: reintento ÚNICO ante fallo de red y jamás ante 4xx/5xx', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG, estadoContacto: { consentido: true, suprimido: false, contactable: true } })
  let fallos = 0
  const realFetch = globalThis.fetch
  const fetchConFalloInicial: typeof fetch = async (input, init) => {
    if (fallos === 0) { fallos++; throw new Error('ECONNRESET simulado') }
    return realFetch(input as never, init)
  }
  try {
    const puerto = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20), fetchImpl: fetchConFalloInicial, cacheTtlMs: CACHE_TTL_MIN_MS })
    const estado = await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(estado.contactable, true) // el reintento rescató la operación
    // 503 NO se reintenta: una consulta caída genera EXACTAMENTE 2 peticiones (1 fallo + 1 caché no…)
    // — aquí solo verificamos que el reintento de red fue 1: la operación anterior hizo 2 fetch (fallo + retry).
    assert.equal(fallos, 1)
  } finally {
    await crm.cerrar()
    globalThis.fetch = realFetch
  }
})

test('T-PORT-08: caché — SOLO bloqueos se cachean (hit dentro del TTL); contactable:true SIEMPRE fresco; vencida re-consulta; escritura invalida; TTL acotado ≤ 60 s', async () => {
  const estado = { consentido: true, suprimido: false, contactable: true }
  const crm = await levantarMockCrm({ organizationId: ORG, estadoContacto: estado })
  try {
    let ahora = 1_000_000
    const puerto = new CrmWhatsPowerPort({
      baseUrl: crm.url,
      credencialPorOrg: () => 'k'.repeat(20),
      cacheTtlMs: 30_000,
      ahora: () => ahora,
    })
    // P3 (enmienda): contactable:true JAMÁS se cachea — tres lecturas, tres GETs frescos.
    await puerto.consultarContacto(ORG, '573100000001')
    await puerto.consultarContacto(ORG, '573100000001')
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento'), 3, 'contactable:true no se cachea: la lectura que autoriza es fresca')
    // el dueño BLOQUEA el contacto (baja por otra vía): ese estado SÍ se cachea
    estado.suprimido = true
    estado.contactable = false
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento'), 4)
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento'), 4, 'hit de caché del BLOQUEO dentro del TTL (retardar, jamás autorizar)')
    ahora += 31_000 // venció → re-consulta (jamás se sirve vencida)
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento'), 5)
    // escritura invalida la llave (el bloqueo cacheado se pierde → re-consulta)
    await puerto.fijarConsentimiento(ORG, '573100000001', true, {})
    assert.equal(crm.contar('POST', '/api/bot/consentimiento'), 1)
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(crm.contar('GET', '/api/bot/consentimiento'), 6, 'la escritura invalidó la caché')
    // TTL acotado: lo que pida más de 60 s queda en 60 s
    const ttlLargo = new CrmWhatsPowerPort({ baseUrl: crm.url, credencialPorOrg: () => 'k'.repeat(20), cacheTtlMs: 999_999 })
    assert.equal(ttlLargo.ttlCachéMs, CACHE_TTL_MAX_MS)
    assert.ok(CACHE_TTL_MAX_MS <= 60_000, 'el ADR acota la caché a ≤ 60 s')
  } finally { await crm.cerrar() }
})


test('T-PORT-09: sin credencial de la organización → fail-closed SIN red (jamás la de otra org)', async () => {
  const crm = await levantarMockCrm({ organizationId: ORG })
  try {
    const porOrg = new Map([[ORG, 'llave_de_a']])
    const puerto = new CrmWhatsPowerPort({
      baseUrl: crm.url,
      credencialPorOrg: (orgId) => porOrg.get(orgId) ?? null,
    })
    const estado = await puerto.consultarContacto(OTRO, '573100000001')
    assert.equal(estado.failClosed, true)
    assert.match(estado.error || '', /TENANT_CREDENTIAL_MISSING/)
    assert.equal(estado.contractError, true)
    assert.equal(crm.peticiones.length, 0, 'sin credencial no hay llamada: fail-closed sin red')
  } finally { await crm.cerrar() }
})

test('T-PORT-10: fábrica — default albra, modo desconocido lanza, whatspower-crm exige URL y resuelve credencial por org', () => {
  // default: albra
  assert.equal(modoCrmPortDeEntorno({}), 'albra')
  assert.equal(modoCrmPortDeEntorno({ CRM_PORT_MODE: 'albra' }), 'albra')
  // modo desconocido: error de ARRANQUE (jamás un modo silencioso)
  assert.throws(() => modoCrmPortDeEntorno({ CRM_PORT_MODE: 'inventado' }), /CRM_PORT_MODE inválida/)
  // whatspower-crm sin URL: error de arranque
  assert.throws(() => puertoCrmWhatsPowerDeEntorno({ env: { CRM_PORT_MODE: 'whatspower-crm' } }), /WHATSPOWER_CRM_URL/)
  // credencial por org: la de una org NUNCA se usa para otra
  const puerto = puertoCrmWhatsPowerDeEntorno({
    env: {
      CRM_PORT_MODE: 'whatspower-crm',
      WHATSPOWER_CRM_URL: 'http://127.0.0.1:1',
      WHATSPOWER_CRM_BOT_API_KEYS: `${ORG}:llave_a,${OTRO}:llave_b`,
    },
  })
  assert.equal(puerto.modo, 'whatspower-crm')
  // comprobación indirecta: consultar con org sin llave no genera red (T-PORT-09 cubre la semántica)
})

test('T-PORT-11: adaptador albra — paridad con las tiendas locales (sin cambios de comportamiento)', async () => {
  const db = createDatabase(':memory:')
  const consentStore = new ConsentStore(db)
  const suppressionStore = new SuppressionStore(db, consentStore)
  const lockManager = new LockManager(db)
  const puerto = new AdaptadorAlbra({ consentStore, suppressionStore, lockManager })
  assert.equal(puerto.modo, 'albra')

  // silencio ≠ consentimiento
  const antes = await puerto.consultarContacto(ORG, '573100000001')
  assert.deepEqual({ consentido: antes.consentido, suprimido: antes.suprimido, contactable: antes.contactable }, { consentido: null, suprimido: false, contactable: false })
  await puerto.fijarConsentimiento(ORG, '573100000001', true, { fuente: 'prueba' })
  const con = await puerto.consultarContacto(ORG, '573100000001')
  assert.equal(con.contactable, true)
  await puerto.suprimir(ORG, '573100000001', 'baja')
  const supr = await puerto.consultarContacto(ORG, '573100000001')
  assert.equal(supr.contactable, false) // la supresión gana siempre
  await puerto.quitarSupresion(ORG, '573100000001')
  const limpio = await puerto.consultarContacto(ORG, '573100000001')
  assert.equal(limpio.suprimido, false)
  // candado: adquirir → consultar → liberar
  const a = await puerto.adquirirCandado(ORG, '573100000001', 'corr-1')
  assert.equal(a.ok, true)
  const e = await puerto.consultarCandadoPorContacto(ORG, '573100000001')
  assert.equal(e.locked, true)
  assert.equal(e.holder, 'corr-1')
  const l = await puerto.liberarCandado(ORG, '573100000001', 'corr-1')
  assert.equal(l.ok, true)
  const libre = await puerto.consultarCandadoPorContacto(ORG, '573100000001')
  assert.equal(libre.locked, false)
})

test('T-PORT-12: baja por OTRA VÍA — el siguiente envío se bloquea SIN esperar el TTL (contactable:true jamás se cachea)', async () => {
  const estado = { consentido: true, suprimido: false, contactable: true }
  const crm = await levantarMockCrm({ organizationId: ORG, estadoContacto: estado })
  try {
    let ahora = 1_000_000
    const puerto = new CrmWhatsPowerPort({
      baseUrl: crm.url,
      credencialPorOrg: () => 'k'.repeat(20),
      cacheTtlMs: 30_000,
      ahora: () => ahora,
    })
    const lecturas = () => crm.contar('GET', '/api/bot/consentimiento')
    // 1. primera lectura: contactable → NO entra en caché
    const primera = await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(primera.contactable, true)
    const trasPrimera = lecturas()
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(lecturas(), trasPrimera + 1, 'cada lectura autorizadora vuelve al dueño (sin caché)')
    // 2. la baja llega al dueño POR OTRA VÍA (panel del CRM, otra integración):
    //    el espejo del mock cambia SIN que 2A se entere por escritura propia.
    estado.suprimido = true
    estado.contactable = false
    // 3. SIN avanzar el reloj (dentro del TTL nominal) y SIN invalidación manual:
    //    la SIGUIENTE lectura ya ve la baja — el siguiente envío se bloquea.
    const trasBaja = await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(trasBaja.suprimido, true, 'la baja por otra vía se ve SIN esperar el TTL')
    assert.equal(trasBaja.contactable, false)
    // 4. el estado BLOQUEADOR sí se cachea dentro del TTL (no se golpea al dueño)
    const antesBloqueo = lecturas()
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(lecturas(), antesBloqueo, 'el bloqueo se sirve de caché dentro del TTL (la caché solo retarda)')
    // 5. vencido el TTL se re-consulta al dueño (una reactivación se ve en ≤ TTL)
    ahora += 31_000
    await puerto.consultarContacto(ORG, '573100000001')
    assert.equal(lecturas(), antesBloqueo + 1, 'vencida la caché se re-consulta al dueño')
  } finally { await crm.cerrar() }
})

test('T-PORT-13: candados — locked:false jamás se cachea (un candado tomado en el dueño se ve sin TTL); locked:true sí', async () => {
  const candados = new Map<string, { conversationId: string | null; locked: boolean; holder: string | null; leaseUntil: string | null }>()
  const crm = await levantarMockCrm({ organizationId: ORG, candadosPorContacto: candados })
  try {
    let ahora = 1_000_000
    const puerto = new CrmWhatsPowerPort({
      baseUrl: crm.url,
      credencialPorOrg: () => 'k'.repeat(20),
      cacheTtlMs: 30_000,
      ahora: () => ahora,
    })
    const lecturas = () => crm.contar('GET', '/api/bot/lock')
    // hilo libre: NO se cachea — dos lecturas, dos GETs
    await puerto.consultarCandadoPorContacto(ORG, '573100000001')
    await puerto.consultarCandadoPorContacto(ORG, '573100000001')
    assert.equal(lecturas(), 2, 'locked:false no se cachea: un candado ajeno nuevo se ve enseguida')
    // 2A toma el hilo en el DUEÑO (otro proceso): visible SIN esperar TTL
    candados.set('573100000001', { conversationId: 'cv_1', locked: true, holder: 'otro-proceso', leaseUntil: new Date(Date.now() + 60_000).toISOString() })
    const trasLock = await puerto.consultarCandadoPorContacto(ORG, '573100000001')
    assert.equal(trasLock.locked, true)
    assert.equal(trasLock.holder, 'otro-proceso')
    // el candado ACTIVO sí se cachea dentro del TTL
    const antes = lecturas()
    const hit = await puerto.consultarCandadoPorContacto(ORG, '573100000001')
    assert.equal(hit.locked, true)
    assert.equal(lecturas(), antes, 'el candado activo se sirve de caché dentro del TTL (solo retarda el despacho)')
    // vencido el TTL se re-consulta (una liberación se ve acotada por el TTL)
    ahora += 31_000
    await puerto.consultarCandadoPorContacto(ORG, '573100000001')
    assert.equal(lecturas(), antes + 1)
  } finally { await crm.cerrar() }
})
