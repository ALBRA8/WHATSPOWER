import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'

/**
 * CRM-WHATSPOWER simulado para las pruebas de contrato del CrmPort (B2, D-041).
 * Implementa las superficies B1 con el eco de organización y modos de fallo
 * controlables; registra TODA petición para que los tests verifiquen qué se
 * pidió y cuántas veces (reintentos, caché).
 *
 * WhatsApp simulado: aquí no hay despacho — la suite entera corre SENT=0.
 */
export interface PeticiónCrm {
  método: string
  ruta: string
  cuerpo: Record<string, unknown> | null
  autorización: string | null
}

export interface OpcionesMockCrm {
  /** orgId que el mock confirma en el eco (TENANT_MISMATCH si se simula otro). */
  organizationId: string
  /** Simular respuestas SIN eco de organización (TENANT_UNVERIFIED). */
  sinEcoOrg?: boolean
  /** Simular eco de OTRA organización. */
  ecoOtraOrg?: string
  /** Simular 503 (base caída) en todas las respuestas. */
  caida?: boolean
  /** Estado de contacto que responde GET /api/bot/consentimiento. */
  estadoContacto?: { consentido: boolean | null; suprimido: boolean; contactable: boolean }
  /** Estado de candado que responde GET /api/bot/lock (por conversationId). */
  candados?: Map<string, { locked: boolean; holder: string | null; leaseUntil: string | null }>
  /** Candados resueltos por contacto (GET ?contacto=). */
  candadosPorContacto?: Map<string, { conversationId: string | null; locked: boolean; holder: string | null; leaseUntil: string | null }>
  /** Acquire siempre 409 con este holder (para probar la respuesta lock_held). */
  adquirirRechazadoPor?: Map<string, { holder: string; leaseUntil: string }>
}

export interface MockCrmWhatsPower {
  server: Server
  url: string
  peticiones: PeticiónCrm[]
  cerrar(): Promise<void>
  contar(método: string, ruta: string): number
}

export async function levantarMockCrm(opciones: OpcionesMockCrm): Promise<MockCrmWhatsPower> {
  const peticiones: PeticiónCrm[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const trozos: Buffer[] = []
    req.on('data', (c: Buffer) => trozos.push(c))
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://mock')
      const ruta = url.pathname
      const cuerpoCrudo = Buffer.concat(trozos).toString('utf8')
      let cuerpo: Record<string, unknown> | null = null
      if (cuerpoCrudo) {
        try { cuerpo = JSON.parse(cuerpoCrudo) } catch { cuerpo = null }
      }
      peticiones.push({
        método: req.method || '',
        ruta: ruta + (url.search || ''),
        cuerpo,
        autorización: (req.headers.authorization as string) || null,
      })

      const responder = (status: number, payload: Record<string, unknown>) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      const eco = (): Record<string, unknown> => {
        if (opciones.sinEcoOrg) return {}
        return { organizationId: opciones.ecoOtraOrg || opciones.organizationId }
      }
      const caida = (): boolean => opciones.caida === true

      if (ruta === '/api/bot/consentimiento' && req.method === 'GET') {
        if (caida()) return responder(503, { ok: false, contactable: false, reason: 'db_unavailable' })
        return responder(200, { ok: true, contacto: url.searchParams.get('contacto'), channel: url.searchParams.get('channel') || 'whatsapp', ...(opciones.estadoContacto || { consentido: null, suprimido: false, contactable: false }), ...eco() })
      }
      if (ruta === '/api/bot/consentimiento' && req.method === 'POST') {
        if (caida()) return responder(503, { ok: false, contactable: false, reason: 'db_unavailable' })
        return responder(200, { ok: true, channel: cuerpo?.channel || 'whatsapp', consentido: cuerpo?.consentido === true, suprimido: false, contactable: cuerpo?.consentido === true, ...eco() })
      }
      if (ruta === '/api/bot/supresion' && req.method === 'POST') {
        if (caida()) return responder(503, { ok: false, contactable: false, reason: 'db_unavailable' })
        return responder(200, { ok: true, channel: cuerpo?.channel || 'whatsapp', consentido: null, suprimido: true, contactable: false, ...eco() })
      }
      if (ruta === '/api/bot/supresion' && req.method === 'DELETE') {
        if (caida()) return responder(503, { ok: false, contactable: false, reason: 'db_unavailable' })
        return responder(200, { ok: true, channel: cuerpo?.channel || 'whatsapp', consentido: null, suprimido: false, contactable: false, ...eco() })
      }
      if (ruta === '/api/bot/lock' && req.method === 'GET') {
        if (caida()) return responder(503, { ok: false, reason: 'db_unavailable' })
        const porContacto = url.searchParams.get('contacto')
        if (porContacto) {
          const estado = opciones.candadosPorContacto?.get(porContacto)
          if (!estado || !estado.conversationId) {
            return responder(200, { ok: true, conversationId: null, contacto: porContacto, locked: false, holder: null, leaseUntil: null, ...eco() })
          }
          return responder(200, { ok: true, conversationId: estado.conversationId, contacto: porContacto, locked: estado.locked, holder: estado.holder, leaseUntil: estado.leaseUntil, ...eco() })
        }
        const cid = url.searchParams.get('conversationId') || ''
        const estado = opciones.candados?.get(cid)
        if (!estado) return responder(404, { error: { code: 'not_found' } })
        return responder(200, { ok: true, conversationId: cid, locked: estado.locked, holder: estado.holder, leaseUntil: estado.leaseUntil, ...eco() })
      }
      if (ruta === '/api/bot/lock' && req.method === 'POST') {
        if (caida()) return responder(503, { ok: false, reason: 'db_unavailable' })
        const cid = String(cuerpo?.conversationId || '')
        const rechazo = opciones.adquirirRechazadoPor?.get(cid)
        if (rechazo) {
          return responder(409, { error: { code: 'lock_held', message: 'retenido' }, locked: true, holder: rechazo.holder, leaseUntil: rechazo.leaseUntil, ...eco() })
        }
        return responder(200, { ok: true, conversationId: cid, locked: true, holder: cuerpo?.holder, leaseUntil: new Date(Date.now() + 300_000).toISOString(), acquiredAt: new Date().toISOString(), renovado: false, ...eco() })
      }
      if (ruta === '/api/bot/lock' && req.method === 'DELETE') {
        if (caida()) return responder(503, { ok: false, reason: 'db_unavailable' })
        const cid = String(cuerpo?.conversationId || '')
        const rechazo = opciones.adquirirRechazadoPor?.get(cid)
        if (rechazo && rechazo.holder !== cuerpo?.holder) {
          return responder(409, { error: { code: 'lock_held', message: 'retenido por otro' }, locked: true, holder: rechazo.holder, leaseUntil: rechazo.leaseUntil, ...eco() })
        }
        return responder(200, { ok: true, conversationId: cid, locked: false, ...eco() })
      }
      responder(404, { error: { code: 'not_found' } })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dirección = server.address() as { port: number }
  return {
    server,
    url: `http://127.0.0.1:${dirección.port}`,
    peticiones,
    contar(método: string, ruta: string): number {
      return peticiones.filter((p) => p.método === método && p.ruta.split('?')[0] === ruta).length
    },
    async cerrar(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
