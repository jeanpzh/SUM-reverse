// Exercise the normative HTTP endpoint through the dedicated synthetic stack.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { qualityCases } from './planning-quality/cases.mjs'
import { api } from './planning-audit/helpers.mjs'

if (process.env.SUM_REDESIGN_SYNTHETIC !== '1') throw new Error('Own synthetic stack required')
const base = new URL(process.env.SUM_REDESIGN_BASE || 'http://127.0.0.1:5436')
if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.pathname !== '/' || base.search || base.hash || base.username || base.password) throw new Error('Dedicated loopback origin required')
const evidence = resolve(process.env.SUM_REDESIGN_EVIDENCE || '../evidence/local/planning-normative-2026-11-10')
await mkdir(evidence, { recursive: true })

const corpus = JSON.parse(await readFile(new URL('../../planning-engine/normative-corpus/v1.json', import.meta.url), 'utf8'))
const fragments = new Map(corpus.chunks.map(fragment => [fragment.id, fragment]))
const citationFields = ['id', 'documentId', 'title', 'article', 'page', 'url', 'excerpt', 'sourceClass', 'scope', 'reviewedAt', 'effectiveFrom', 'effectiveTo']
const historicalQuestion = '¿Cuál es la carga lectiva máxima?'
const historicalCases = [
  { id: '2026-11-10-unknown', question: historicalQuestion, teacherType: 'unknown', expectsCitations: false },
  { id: '2026-11-10-ordinary', question: historicalQuestion, teacherType: 'ordinario', expectsCitations: true },
]
const observations = []
for (const item of [...historicalCases, ...qualityCases]) {
  const request = {
    question: item.question,
    facultyId: 'FISI',
    academicPeriod: '2027-I',
    asOf: '2026-11-10',
    teacherType: item.teacherType,
  }
  if (item.follows) request.previousQuestion = qualityCases.find(parent => parent.id === item.follows).question
  const response = await fetch(new URL(`${api}/normativa/consultas`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base.origin },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(15000),
  })
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.question, request.question)
  assert.equal(result.retrievalMode, 'lexical-only')
  assert.equal(result.generation.mode, 'extractive')
  assert.equal(result.generation.fallbackReason, 'disabled')
  if (item.expectsCitations !== undefined) {
    assert.equal(result.status, 'not-determined')
    assert.equal(result.citations.length > 0, item.expectsCitations)
  }

  const citations = result.citations.map(citation => {
    const fragment = fragments.get(citation.id)
    const backed = Boolean(fragment && citationFields.every(field => isDeepStrictEqual(citation[field], fragment[field])))
    return { id: citation.id, backed }
  })
  observations.push({ id: item.id, request, result, citations })
  console.log(`${item.id}: ${citations.filter(citation => !citation.backed).length}/${citations.length} citations without backing fragments`)
}

const citationOccurrences = observations.flatMap(item => item.citations)
const unsupported = citationOccurrences.filter(citation => !citation.backed).length
const metric = {
  questionCount: observations.length,
  citationCount: citationOccurrences.length,
  citationsWithoutBackingFragment: unsupported,
  shareWithoutBackingFragment: citationOccurrences.length ? unsupported / citationOccurrences.length : null,
}
await writeFile(resolve(evidence, 'kri.json'), JSON.stringify({
  commitSha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  provider: 'disabled',
  metric,
  observations,
}, null, 2) + '\n')
console.log(JSON.stringify(metric))
assert.ok(metric.citationCount > 0, 'The KRI requires at least one emitted citation')
assert.equal(unsupported, 0, 'Every citation must match a canonical fragment and its metadata')
