/**
 * P5 — Regresión de documentación de credenciales entre servicios (merge de
 * impl/fix-funcionales-20261112). El emparejamiento de credenciales de
 * servicio 2A ↔ 2B debe estar documentado en README y .env.example: el mismo
 * par orgId:credencial en ORG_SERVICE_CREDENTIALS (aquí) y
 * WHATSPOWER_ORG_CREDENTIALS (en Ultra), con la advertencia de no reutilizar
 * secretos globales. ANTES del merge este test FALLA (la guía cruzada no
 * existía); DESPUÉS pasa.
 */
import { test } from 'node:test'
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('P5-DOC-01: README documenta el emparejamiento ORG_SERVICE_CREDENTIALS ↔ WHATSPOWER_ORG_CREDENTIALS', () => {
  const readme = readFileSync(path.join(raiz, 'README.md'), 'utf8')
  assert.match(readme, /ORG_SERVICE_CREDENTIALS/, 'README debe nombrar ORG_SERVICE_CREDENTIALS')
  assert.match(readme, /WHATSPOWER_ORG_CREDENTIALS/, 'README debe nombrar la contraparte de Ultra')
  assert.match(readme, /CRM_API_KEYS/, 'README debe documentar CRM_API_KEYS por organización')
})

test('P5-DOC-02: .env.example advierte no reutilizar secretos globales para credenciales de Ultra', () => {
  const envExample = readFileSync(path.join(raiz, '.env.example'), 'utf8')
  assert.match(envExample, /WHATSPOWER_ORG_CREDENTIALS/, '.env.example debe citar la contraparte de Ultra')
  assert.match(envExample, /no reutilices|No reutilices/i, 'debe advertir contra reutilizar secretos')
  assert.match(envExample, /hash/i, 'debe recordar que solo se persisten hashes')
})
