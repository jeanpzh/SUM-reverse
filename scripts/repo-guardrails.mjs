import fs from 'node:fs'
import path from 'node:path'

const SKIP_DIRS = new Set(['node_modules', '.venv', '.git', 'dist', '__pycache__', '.hypothesis', '.pytest_cache', 'datos-reales'])
const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/
const DATOS_REALES_GUARD_ALLOWLIST = new Set([
  'planning-engine/rag_sources.py',
  'planning-engine/bedrock_credentials.py',
  'planning-engine/eval/run_assistant_eval.py',
])
const FORBIDDEN_GLOSSARY_RE = /\b(?:generador\s+ia|solver\s+ia|copiloto\s+de\s+horarios|auto-correcci[oó]n|asignaci[oó]n\s+autom[aá]tica\s+ia)\b/i

function walkFiles(baseDir, rootDir, predicate, out = []) {
  if (!fs.existsSync(baseDir)) return out
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(baseDir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, rootDir, predicate, out)
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, full).replace(/\\/g, '/')
      if (predicate(rel)) out.push({ full, rel })
    }
  }
  return out
}

export function checkPrivateDataExclusion(rootDir) {
  const errors = []
  const gitignorePath = path.join(rootDir, '.gitignore')
  const gitignore = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : ''
  if (!/^\s*\/?datos-reales\/\s*$/m.test(gitignore)) {
    errors.push('.gitignore must exclude datos-reales/')
  }

  const codegraphPath = path.join(rootDir, 'codegraph.json')
  if (!fs.existsSync(codegraphPath)) {
    errors.push('codegraph.json missing (must exclude datos-reales/)')
  } else {
    const cg = JSON.parse(fs.readFileSync(codegraphPath, 'utf8'))
    const excludes = Array.isArray(cg.exclude) ? cg.exclude : []
    if (!excludes.includes('datos-reales/') || !excludes.includes('**/datos-reales/**')) {
      errors.push('codegraph.json exclude must contain datos-reales/ and **/datos-reales/**')
    }
  }

  const runtimeRoots = ['client/src', 'backend/src', 'shared', 'planning-engine']
  for (const sub of runtimeRoots) {
    const files = walkFiles(
      path.join(rootDir, sub),
      rootDir,
      (rel) => /\.(?:[cm]?[jt]sx?|py)$/.test(rel) && !TEST_FILE_RE.test(rel) && !DATOS_REALES_GUARD_ALLOWLIST.has(rel),
    )
    for (const { full, rel } of files) {
      const text = fs.readFileSync(full, 'utf8')
      if (/datos-reales/i.test(text)) {
        errors.push(`Runtime file references datos-reales/: ${rel}`)
      }
    }
  }
  return errors
}

export function checkNoDuplicateServerDir(rootDir) {
  return fs.existsSync(path.join(rootDir, 'server'))
    ? ['Duplicate server/ directory found at repo root; NestJS backend lives exclusively in backend/']
    : []
}

export function checkNoLiveSumRuntimeCalls(rootDir) {
  const errors = []
  for (const sub of ['client/src', 'backend/src', 'shared', 'planning-engine']) {
    const files = walkFiles(
      path.join(rootDir, sub),
      rootDir,
      (rel) => /\.(?:[cm]?[jt]sx?|py)$/.test(rel) && !TEST_FILE_RE.test(rel),
    )
    for (const { full, rel } of files) {
      const text = fs.readFileSync(full, 'utf8')
      if (/sum\.unmsm\.edu\.pe/i.test(text)) {
        errors.push(`Runtime file references live production SUM host (sum.unmsm.edu.pe): ${rel}`)
      }
    }
  }
  return errors
}

export function checkPlanningStudentTokenIsolation(rootDir) {
  const errors = []
  const screensDir = path.join(rootDir, 'client/src/screens')
  if (!fs.existsSync(screensDir)) return errors
  for (const entry of fs.readdirSync(screensDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = path.join(screensDir, entry.name)
    const rel = `client/src/screens/${entry.name}`
    const text = fs.readFileSync(full, 'utf8')
    if (/^(?:Planning|Academic).*\.css$/.test(entry.name) && /--sum-/.test(text)) {
      errors.push(`Internal planning stylesheet references student --sum-* token: ${rel}`)
    }
    if (/^(?:RegularEnrollment|EnrollmentInfo|Profile|Student|WeeklySchedule|AcademicHistory).*\.(?:css|tsx?)$/.test(entry.name)) {
      if (/--planning-/.test(text) || /\bAcademicScheduling\b/.test(text)) {
        errors.push(`Student SUM screen references internal planning token/screen: ${rel}`)
      }
    }
  }
  return errors
}

export function checkForbiddenGlossaryTermsInUi(rootDir) {
  const errors = []
  const targets = [
    ...walkFiles(path.join(rootDir, 'client/src/screens'), rootDir, (rel) => /(?:Planning|Academic)[^/]*\.tsx?$/.test(rel) && !TEST_FILE_RE.test(rel)),
    ...walkFiles(path.join(rootDir, 'planning-engine/assistant'), rootDir, (rel) => rel.endsWith('.py') && !TEST_FILE_RE.test(rel)),
  ]
  for (const { full, rel } of targets) {
    const text = fs.readFileSync(full, 'utf8')
    const match = text.match(FORBIDDEN_GLOSSARY_RE)
    if (match) {
      errors.push(`Forbidden glossary synonym "${match[0]}" found in ${rel} (use Propuesta/Pendiente/Recomendación/Consejero)`)
    }
  }
  return errors
}

export function checkMarkdownLinks(rootDir, relFiles) {
  const errors = []
  const linkRe = /\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g
  for (const rel of relFiles) {
    const full = path.join(rootDir, rel)
    if (!fs.existsSync(full)) {
      errors.push(`Missing agent doc: ${rel}`)
      continue
    }
    const text = fs.readFileSync(full, 'utf8').replace(/```[\s\S]*?```/g, '')
    for (const m of text.matchAll(linkRe)) {
      const target = m[1]
      if (/^(?:https?:|mailto:|#)/i.test(target)) continue
      const resolved = target.startsWith('/') ? target : path.resolve(path.dirname(full), target)
      if (!fs.existsSync(resolved)) {
        errors.push(`Broken markdown link in ${rel}: ${target}`)
      }
    }
  }
  return errors
}

export function runAllGuardrails(rootDir, docFiles) {
  return [
    ...checkPrivateDataExclusion(rootDir),
    ...checkNoDuplicateServerDir(rootDir),
    ...checkNoLiveSumRuntimeCalls(rootDir),
    ...checkPlanningStudentTokenIsolation(rootDir),
    ...checkForbiddenGlossaryTermsInUi(rootDir),
    ...(docFiles ? checkMarkdownLinks(rootDir, docFiles) : []),
  ]
}
