/**
 * planificador-guards.test.ts — T2 (2026-12-05): justificación del guard de
 * reentrada del planificador de 2A (src/engine/scheduler.ts), tras la
 * auditoría del patrón que atascó al worker 2B («una promesa en vuelo
 * asignada a una función async que se ejecuta de inmediato, cuyo finally
 * limpia esa misma variable»).
 *
 * VEREDICTO DE LA AUDITORÍA EN 2A: NO hay ninguna ocurrencia del patrón
 * peligroso. El guard del planificador es un flag BOOLEANO (`busy`) fijado
 * SÍNCRONAMENTE ANTES del cuerpo async y liberado en su finally:
 *
 *     if (busy) return { skippedBecauseBusy: true }
 *     busy = true
 *     try { ... await runDueFlowWaits(...) ... } finally { busy = false }
 *
 * Como el flag ya es true ANTES de que el cuerpo corra, un cuerpo que
 * complete síncronamente (o que lance) libera el guard en el orden correcto —
 * jamás queda atrapada una promesa ya asentada (a diferencia del guard de
 * PROMESA del worker 2B, donde la asignación llegaba tarde). Estas pruebas
 * fijan esa propiedad:
 *
 *   PG-01  pasadas SECUENCIALES sobre colas vacías: ambas corren (el guard
 *          se libera tras cada pasada — la propiedad que el fallo del worker
 *          2B rompía: tras vaciar la cola, el bucle sigue).
 *   PG-02  pasadas CONCURRENTES: la segunda se salta (skippedBecauseBusy) y
 *          hay UNA sola pasada en vuelo.
 *   PG-03  una pasada que LANZA deja el guard LIBERADO: la siguiente pasada
 *          corre (el finally libera aunque el cuerpo falle).
 *
 * Base de datos ':memory:': sin ficheros y sin red.
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { createDatabase } from '../src/db.ts'
import { FlowEngine } from '../src/engine/flow-engine.ts'
import { startScheduler } from '../src/engine/scheduler.ts'
import { MockTransportSender } from '../src/adapters/transport.ts'

test('PG-01: pasadas secuenciales sobre colas vacías — el guard se libera tras cada pasada (el bucle sigue)', async () => {
  const db = createDatabase(':memory:')
  const engine = new FlowEngine(db)
  const h = startScheduler({
    engine,
    transport: new MockTransportSender(),
    intervalMs: 1000,
    log: () => {},
  })
  try {
    const t1 = await h.tick()
    assert.strictEqual(t1.skippedBecauseBusy, false, 'la 1ª pasada corre')
    const t2 = await h.tick()
    assert.strictEqual(t2.skippedBecauseBusy, false, 'la 2ª pasada NO se salta: el guard se liberó tras la primera')
    const t3 = await h.tick()
    assert.strictEqual(t3.skippedBecauseBusy, false, 'y la 3ª también corre (sin promesa atrapada)')
  } finally {
    h.stop()
  }
  assert.strictEqual(h.isRunning(), false, 'stop() apaga el temporizador')
})

test('PG-02: pasadas concurrentes — la segunda se salta y hay UNA sola pasada en vuelo', async () => {
  const db = createDatabase(':memory:')
  const engine = new FlowEngine(db)
  const h = startScheduler({
    engine,
    transport: new MockTransportSender(),
    intervalMs: 1000,
    log: () => {},
  })
  try {
    // busy se fija síncronamente ANTES del primer await del cuerpo: una
    // segunda llamada en el mismo tramo síncrono se encuentra el guard puesto.
    const p1 = h.tick()
    const p2 = h.tick()
    const [t1, t2] = await Promise.all([p1, p2])
    const saltadas = [t1, t2].filter((t) => t.skippedBecauseBusy).length
    assert.strictEqual(saltadas, 1, 'exactamente UNA de las dos pasadas se salta')
    assert.ok(t1.skippedBecauseBusy === false, 'la primera pasada corrió')
  } finally {
    h.stop()
  }
})

test('PG-03: una pasada que LANZA deja el guard liberado — la siguiente pasada corre', async () => {
  const db = createDatabase(':memory:')
  const engine = new FlowEngine(db)
  const h = startScheduler({
    engine,
    transport: new MockTransportSender(),
    intervalMs: 1000,
    log: () => {},
  })
  try {
    // el executor de esperas consulta engine.dueFlowWaits: si lanza, el error
    // sube al try/catch del tick (la pasada falla SIN pegar el guard).
    const originalDue = engine.dueFlowWaits
    engine.dueFlowWaits = () => {
      throw new Error('fallo inyectado de dueFlowWaits')
    }
    const t1 = await h.tick()
    assert.match(t1.error ?? '', /fallo inyectado/, 'la pasada reporta el fallo')
    assert.strictEqual(t1.waits, null)

    // restaurado el engine, la siguiente pasada corre (guard liberado por el
    // finally aunque el cuerpo lanzó — jamás atrapada una promesa asentada).
    engine.dueFlowWaits = originalDue
    const t2 = await h.tick()
    assert.strictEqual(t2.skippedBecauseBusy, false, 'la siguiente pasada NO se salta: el guard se liberó')
    assert.strictEqual(t2.error, undefined, 'la siguiente pasada es limpia')
  } finally {
    h.stop()
  }
})
