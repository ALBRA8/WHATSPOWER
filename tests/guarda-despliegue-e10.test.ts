/**
 * guarda-despliegue-e10.test.ts — T4 (2026-12-05): la guarda DESPLIEGUE /
 * CRM_PORT_MODE (enmienda E-10) en 2A — UNA PRUEBA POR FILA DE LA MATRIZ, con
 * PROCESO HIJO. Cada fila lanza el proceso REAL (src/server.ts) con el
 * entorno de la fila:
 *
 *   R1  sin DESPLIEGUE (el standalone actual)      → ARRANCA; /api/health con
 *       crm_port_mode=albra, mode_verified=true (el modo standalone NO cambia).
 *   R2  DESPLIEGUE=standalone + albra              → ARRANCA (health despliegue=standalone).
 *   R3  DESPLIEGUE=standalone + whatspower-crm     → exit≠0 (un standalone no apunta a un dueño).
 *   R4  DESPLIEGUE=producto-3-niveles + albra      → exit≠0 (el producto exige el puerto al dueño, E-2/H-04).
 *   R5  DESPLIEGUE=producto-3-niveles + whatspower-crm sin URL → exit≠0 (exige WHATSPOWER_CRM_URL).
 *   R6  DESPLIEGUE=producto-3-niveles + whatspower-crm + URL → ARRANCA; health con crm_port_mode=whatspower-crm,
 *       despliegue=producto-3-niveles, mode_verified=true (la guarda NO hace sondas de red).
 *   R7  DESPLIEGUE=valor desconocido               → exit≠0 (DESPLIEGUE inválida).
 *   R8  CRM_PORT_MODE inválida (sin DESPLIEGUE)    → exit≠0 (error de fábrica previo, fila de la matriz).
 *
 * Las filas que ARRANCAN se verifican contra /api/health (GET público) y se
 * apagan con SIGTERM. Las filas que FALLAN salen ≠ 0 rápido, con el mensaje
 * de la matriz en stderr y ANTES de escuchar cualquier puerto.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'

/** Raíz del repo derivada de ESTE archivo (independiente del cwd del runner). */
const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Puerto libre prestado por el SO (se libera antes de usarlo). */
function puertoLibre(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number }
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

/** Lanza el servidor REAL de 2A con el entorno de la fila. */
function lanzar(extraEnv: Record<string, string>, port: number, dbDir: string) {
  // aislamiento: sin .env del repo ni herencia de configuración del entorno de
  // pruebas. (Nota: claves con valor undefined en el env de spawn dejan al
  // hijo COLGADO — se eliminan con delete, jamás se pasan como undefined.)
  const envBase = { ...process.env } as Record<string, string | undefined>
  for (const k of ['DESPLIEGUE', 'CRM_PORT_MODE', 'WHATSPOWER_CRM_URL', 'NODE_ENV', 'SCHEDULER_ENABLED']) delete envBase[k]
  return spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
    cwd: RAIZ,
    env: {
      ...envBase,
      PORT: String(port),
      WP_DB_PATH: join(dbDir, '2a.db'),
      WP_REPLAY_DB_PATH: join(dbDir, 'replay.db'),
      SCHEDULER_ENABLED: 'false',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function esperarSalida(hijo: ReturnType<typeof spawn>, timeoutMs = 15_000): Promise<{ code: number | null; stderr: string }> {
  // UNA sola promesa con los listeners registrados SÍNCRONAMENTE (dos awaits
  // encadenados pierden el evento 'exit': el segundo listener se adjunta
  // cuando el evento ya se emitió).
  let stderrAcc = ''
  hijo.stderr?.on('data', (d) => { stderrAcc += String(d) })
  hijo.stdout?.on('data', () => { /* drenar stdout */ })
  return await new Promise((resolve) => {
    const t = setTimeout(() => hijo.kill('SIGKILL'), timeoutMs)
    hijo.on('exit', (code) => {
      clearTimeout(t)
      resolve({ code, stderr: stderrAcc })
    })
  })
}

async function esperarSalud(port: number, timeoutMs = 20_000): Promise<Record<string, unknown>> {
  const inicio = Date.now()
  while (Date.now() - inicio < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`)
      if (r.ok) return (await r.json()) as Record<string, unknown>
    } catch { /* aún no escucha: reintentar */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`/api/health no respondió en ${timeoutMs}ms (puerto ${port})`)
}

async function apagar(hijo: ReturnType<typeof spawn>): Promise<void> {
  hijo.kill('SIGTERM')
  await new Promise<void>((resolve) => hijo.on('exit', () => resolve()))
}

describe('T4 — matriz de arranque E-10 en 2A (DESPLEGUE × CRM_PORT_MODE): una prueba por fila con proceso hijo', () => {
  it('R1: sin DESPLIEGUE — el standalone actual NO cambia: arranca y /api/health reporta crm_port_mode=albra y mode_verified=true', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10a-r1-'))
    const port = await puertoLibre()
    const hijo = lanzar({}, port, dbDir)
    try {
      const salud = await esperarSalud(port)
      assert.strictEqual(salud.status, 'ok')
      assert.strictEqual(salud.crm_port_mode, 'albra', 'sin CRM_PORT_MODE el modo es albra (como siempre)')
      assert.strictEqual(salud.mode_verified, true, 'la guarda corrió al arranque')
      assert.strictEqual(salud.despliegue, null, 'sin DESPLIEGUE no hay fila explícita (comportamiento histórico)')
    } finally {
      await apagar(hijo)
    }
  })

  it('R2: DESPLIEGUE=standalone + CRM_PORT_MODE=albra → ARRANCA con despliegue=standalone', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10a-r2-'))
    const port = await puertoLibre()
    const hijo = lanzar({ DESPLIEGUE: 'standalone', CRM_PORT_MODE: 'albra' }, port, dbDir)
    try {
      const salud = await esperarSalud(port)
      assert.strictEqual(salud.despliegue, 'standalone')
      assert.strictEqual(salud.crm_port_mode, 'albra')
      assert.strictEqual(salud.mode_verified, true)
    } finally {
      await apagar(hijo)
    }
  })

  it('R3: DESPLIEGUE=standalone + CRM_PORT_MODE=whatspower-crm → exit≠0 con el mensaje de la matriz (fail rápido, sin escuchar puerto)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10a-r3-'))
    const port = await puertoLibre()
    const hijo = lanzar({ DESPLIEGUE: 'standalone', CRM_PORT_MODE: 'whatspower-crm' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, null, 'el proceso salió rápido (no quedó colgado)')
    assert.notStrictEqual(code, 0, 'la fila inválida NO arranca')
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /standalone es incompatible con CRM_PORT_MODE=whatspower-crm/)
    const intento = await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true).catch(() => false)
    assert.strictEqual(intento, false, 'jamás llegó a escuchar el puerto (falla rápida)')
  })

  it('R4: DESPLIEGUE=producto-3-niveles + CRM_PORT_MODE=albra → exit≠0 (el producto exige el puerto al dueño)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10a-r4-'))
    const port = await puertoLibre()
    const hijo = lanzar({ DESPLIEGUE: 'producto-3-niveles', CRM_PORT_MODE: 'albra' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /exige CRM_PORT_MODE=whatspower-crm/)
  })

  it('R5: DESPLIEGUE=producto-3-niveles + whatspower-crm SIN WHATSPOWER_CRM_URL → exit≠0 (exige la URL del dueño)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10a-r5-'))
    const port = await puertoLibre()
    const hijo = lanzar({ DESPLIEGUE: 'producto-3-niveles', CRM_PORT_MODE: 'whatspower-crm' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /exige WHATSPOWER_CRM_URL/)
  })

  it('R6: DESPLIEGUE=producto-3-niveles + whatspower-crm + URL → ARRANCA; health con crm_port_mode=whatspower-crm y mode_verified=true (la guarda no hace sondas de red)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10a-r6-'))
    const port = await puertoLibre()
    const hijo = lanzar({
      DESPLIEGUE: 'producto-3-niveles',
      CRM_PORT_MODE: 'whatspower-crm',
      WHATSPOWER_CRM_URL: 'http://127.0.0.1:59998',
    }, port, dbDir)
    try {
      const salud = await esperarSalud(port)
      assert.strictEqual(salud.despliegue, 'producto-3-niveles')
      assert.strictEqual(salud.crm_port_mode, 'whatspower-crm')
      assert.strictEqual(salud.mode_verified, true)
    } finally {
      await apagar(hijo)
    }
  })

  it('R7: DESPLIEGUE con valor desconocido → exit≠0 (DESPLIEGUE inválida)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10a-r7-'))
    const port = await puertoLibre()
    const hijo = lanzar({ DESPLIEGUE: 'en-la-nube' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /Matriz de arranque E-10/)
    assert.match(stderr, /DESPLIEGUE inválida/)
  })

  it('R8: CRM_PORT_MODE inválida sin DESPLIEGUE → exit≠0 (el error de fábrica previo se conserva como fila de la matriz)', { timeout: 40_000 }, async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'e10a-r8-'))
    const port = await puertoLibre()
    const hijo = lanzar({ CRM_PORT_MODE: 'basura' }, port, dbDir)
    const { code, stderr } = await esperarSalida(hijo)
    assert.notStrictEqual(code, 0)
    assert.match(stderr, /CRM_PORT_MODE inválida/)
  })
})
