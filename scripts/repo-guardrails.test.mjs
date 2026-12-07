import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkForbiddenGlossaryTermsInUi,
  checkMarkdownLinks,
  checkNoDuplicateServerDir,
  checkNoLiveSumRuntimeCalls,
  checkPlanningStudentTokenIsolation,
  checkPrivateDataExclusion,
  runAllGuardrails,
} from './repo-guardrails.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function listProjectAgentDocs(rootDir) {
  const candidates = [
    'AGENTS.md',
    'client/AGENTS.md',
    'backend/AGENTS.md',
    'GLOSSARY.md',
    'docs/design-direction.md',
    'planning-engine/docs/assistant-architecture.md',
  ].filter((rel) => fs.existsSync(path.join(rootDir, rel)))

  for (const base of ['.agents/skills', 'client/.agents/skills', 'backend/.agents/skills']) {
    const dir = path.join(rootDir, base)
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('sum-')) continue
      const skillFile = `${base}/${entry.name}/SKILL.md`
      if (fs.existsSync(path.join(rootDir, skillFile))) candidates.push(skillFile)
    }
  }
  return candidates
}

function withTempRepo(setup, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-guardrails-'))
  try {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'datos-reales/\n')
    fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify({ exclude: ['datos-reales/', '**/datos-reales/**'] }))
    setup(dir)
    fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('live repository passes all structural, privacy, token, glossary and link guardrails', () => {
  const errors = runAllGuardrails(REPO_ROOT, listProjectAgentDocs(REPO_ROOT))
  assert.deepEqual(errors, [])
})

test('private data guardrail fails on missing .gitignore, codegraph exclusion, or runtime reference', () => {
  withTempRepo((dir) => {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n')
  }, (dir) => {
    assert.ok(checkPrivateDataExclusion(dir).some((e) => e.includes('.gitignore')))
  })

  withTempRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify({ exclude: ['node_modules/'] }))
  }, (dir) => {
    assert.ok(checkPrivateDataExclusion(dir).some((e) => e.includes('codegraph.json')))
  })

  withTempRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'backend/src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'backend/src/leak.ts'), "const p = 'datos-reales/dump.json'\n")
  }, (dir) => {
    assert.ok(checkPrivateDataExclusion(dir).some((e) => e.includes('backend/src/leak.ts')))
  })
})

test('duplicate server/, live SUM URL, token isolation, glossary and broken links fail on real violations', () => {
  withTempRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'server'))
  }, (dir) => {
    assert.equal(checkNoDuplicateServerDir(dir).length, 1)
  })

  withTempRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'client/src'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'client/src/proxy.ts'), "fetch('https://sum.unmsm.edu.pe/api')\n")
  }, (dir) => {
    assert.equal(checkNoLiveSumRuntimeCalls(dir).length, 1)
  })

  withTempRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'client/src/screens'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'client/src/screens/PlanningBad.css'), '.x { color: var(--sum-blue); }\n')
    fs.writeFileSync(path.join(dir, 'client/src/screens/RegularEnrollment.css'), '.y { color: var(--planning-fg); }\n')
  }, (dir) => {
    assert.equal(checkPlanningStudentTokenIsolation(dir).length, 2)
  })

  withTempRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'client/src/screens'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'client/src/screens/PlanningChat.tsx'), 'export const t = "Usa el generador IA"\n')
  }, (dir) => {
    assert.equal(checkForbiddenGlossaryTermsInUi(dir).length, 1)
  })

  withTempRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'See [missing](docs/does-not-exist.md)\n')
  }, (dir) => {
    assert.equal(checkMarkdownLinks(dir, ['AGENTS.md']).length, 1)
  })
})
