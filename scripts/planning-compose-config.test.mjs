import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

function planningConfig({ overlays = [], env = {} } = {}) {
  const files = ['compose.planning.yaml', ...overlays].flatMap(file => ['-f', file])
  const result = spawnSync('docker', ['compose', '--env-file', '/dev/null', ...files, 'config', '--format', 'json'], {
    encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('planning distribution defaults to deterministic mode without a Bedrock key', () => {
  const { services, secrets, volumes } = planningConfig()
  assert.equal(services.engine.network_mode, 'service:backend')
  assert.equal(services.engine.environment.SUM_LLM_PROVIDER, 'disabled')
  assert.equal(services.engine.environment.AWS_BEARER_TOKEN_BEDROCK_FILE, undefined)
  assert.equal(services.engine.environment.SUM_RAG_SOURCE, 'local')
  assert.equal(secrets, undefined)
  assert.equal(services.engine.ports, undefined)
  assert.equal(services.backend.ports, undefined)
  assert.equal(services.frontend.ports[0].host_ip, '127.0.0.1')
  assert.equal(services.frontend.ports[0].published, '5180')
  assert.equal(services.frontend.depends_on.engine.condition, 'service_healthy')
  assert.equal(services.backend.environment.SUM_PLANNING_ENGINE_URL, 'http://127.0.0.1:3220')
  assert.ok(volumes['academic-drafts'])
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.environment?.AWS_BEARER_TOKEN_BEDROCK, undefined, name)
    assert.equal(service.environment?.MATRICULA_SNAPSHOT_DIR, undefined, name)
    assert.equal(service.secrets, undefined, name)
    assert.ok(!(service.volumes ?? []).some(volume => volume.type === 'bind'), name)
  }
})

test('explicit Bedrock chat opt-in mounts the key only in the engine', () => {
  const { services, secrets } = planningConfig({
    overlays: ['compose.planning-bedrock.yaml'],
    env: { AWS_BEARER_TOKEN_BEDROCK: 'synthetic-config-only', SUM_LLM_PROVIDER: 'bedrock_converse' },
  })
  assert.equal(services.engine.environment.SUM_LLM_PROVIDER, 'bedrock_converse')
  assert.equal(services.engine.environment.AWS_BEARER_TOKEN_BEDROCK_FILE, '/run/secrets/bedrock_api_key')
  assert.equal(secrets.bedrock_api_key.environment, 'AWS_BEARER_TOKEN_BEDROCK')
  assert.deepEqual(services.engine.secrets.map(({ source }) => source), ['bedrock_api_key'])
  for (const [name, service] of Object.entries(services)) {
    assert.equal(service.environment?.AWS_BEARER_TOKEN_BEDROCK, undefined, name)
  }
  assert.equal(services.backend.secrets, undefined)
  assert.equal(services.frontend.secrets, undefined)
})

test('semantic overlay gates serving on explicit index completion without exposing PostgreSQL', () => {
  const { services, secrets, volumes } = planningConfig({
    overlays: ['compose.planning-rag.yaml'],
    env: { AWS_BEARER_TOKEN_BEDROCK: 'synthetic-config-only' },
  })
  assert.equal(secrets.bedrock_api_key.environment, 'AWS_BEARER_TOKEN_BEDROCK')
  assert.equal(services.engine.environment.SUM_LLM_PROVIDER, 'disabled')
  assert.equal(services['vector-db'].ports, undefined)
  assert.equal(services['rag-index'].network_mode, 'service:backend')
  assert.deepEqual(services['rag-index'].command.slice(-1), ['rag_ingest.py'])
  assert.equal(services.engine.depends_on['rag-index'].condition, 'service_completed_successfully')
  assert.equal(services['rag-index'].environment.SUM_RAG_SOURCE, 'local')
  for (const name of ['rag-index', 'engine']) {
    assert.equal(services[name].environment.SUM_RAG_EMBEDDING_MODEL, 'amazon.titan-embed-text-v2:0')
    assert.equal(services[name].environment.SUM_RAG_EMBEDDING_DIMENSIONS, '1024')
    assert.equal(services[name].environment.SUM_RAG_DATABASE_URL, services.engine.environment.SUM_RAG_DATABASE_URL)
    assert.equal(services[name].environment.AWS_BEARER_TOKEN_BEDROCK, undefined)
    assert.equal(services[name].environment.AWS_BEARER_TOKEN_BEDROCK_FILE, '/run/secrets/bedrock_api_key')
    assert.deepEqual(services[name].secrets.map(({ source }) => source), ['bedrock_api_key'])
  }
  assert.ok(volumes['normative-vectors'])
})
