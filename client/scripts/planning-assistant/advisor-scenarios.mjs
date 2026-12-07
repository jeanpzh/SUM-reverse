import assert from 'node:assert/strict'
import {
  api, applyAssistantOption, assistantButton, assistantDialog, assistantOptions, assistantTurnEndpoint,
  generate, json, resolveWithAssistant, response,
} from '../planning-audit/helpers.mjs'

const impact = card => card.getByLabel(/^Impacto verificado:/)

async function analyze(page, proposal) {
  const pending = response(page, assistantTurnEndpoint)
  await resolveWithAssistant(page).click()
  const turn = await json(await pending)
  assert.equal(turn.proposalId, proposal.proposalId)
  assert.equal(turn.editVersion, proposal.editVersion)
  assert.ok(turn.options.length > 0, 'El asistente debe ofrecer escenarios simulados')
  const card = assistantOptions(page).filter({ has: page.getByRole('heading', { name: turn.options[0].label, exact: true }) }).last()
  await impact(card).waitFor()
  return card
}

export const advisorScenarios = [
  ['advisor-proposal-change-invalidates-impact', async ({ page }) => {
    const original = await generate(page, true)
    const card = await analyze(page, original)
    assert.equal(await applyAssistantOption(card).isEnabled(), true)
    const regenerated = await generate(page)
    assert.notEqual(regenerated.proposalId, original.proposalId)

    await page.getByRole('button', { name: 'Abrir asistente', exact: true }).click()
    const stale = card.getByRole('button', { name: 'Propuesta anterior', exact: true })
    await stale.waitFor()
    assert.equal(await stale.isDisabled(), true)
    assert.equal(await applyAssistantOption(card).count(), 0)
    await analyze(page, regenerated)
  }],
  ['advisor-applies-only-on-command-and-regenerates', async ({ page, base }) => {
    const generations = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/v1/propuestas')) {
        generations.push(request.postDataJSON())
      }
    })
    const original = await generate(page, true)
    const card = await analyze(page, original)
    assert.equal(generations.length, 1, 'Analizar y simular no regenera la propuesta')
    const pending = response(page, '/propuestas')
    await applyAssistantOption(card).click()
    const regenerated = await json(await pending)
    assert.notEqual(regenerated.proposalId, original.proposalId)
    await card.getByRole('button', { name: 'Aplicada', exact: true }).waitFor()
    assert.equal(generations.length, 2)
    const drafts = await json(await page.request.get(`${base}${api}/borradores`))
    assert.deepEqual(drafts.items, [], 'Aplicar el escenario no guarda ni publica implícitamente')
    const publications = await json(await page.request.get(`${base}${api}/publicaciones`))
    assert.deepEqual(publications.items, [])
  }],
  ['advisor-retry-preserves-requested-constraints', context => retryScenario(context, true)],
  ['advisor-retry-preserves-unrestricted-request', context => retryScenario(context, false)],
]

async function retryScenario({ page }, restricted) {
  const proposal = await generate(page, true)
  const attempted = []
  await page.route(`**${assistantTurnEndpoint}`, async route => {
    attempted.push(route.request().postDataJSON())
    if (attempted.length === 1) await route.abort()
    else await route.continue()
  })
  await page.getByRole('button', { name: 'Abrir asistente', exact: true }).click()
  await assistantButton(page, restricted ? 'Completar sin usar sábados' : /^Resolver \d+ pendientes$/).click()
  const pending = response(page, assistantTurnEndpoint)
  await assistantButton(page, 'Reintentar').click()
  const turn = await json(await pending)
  await assistantDialog(page).getByLabel(/^Impacto verificado:/).first().waitFor()
  assert.equal(turn.proposalId, proposal.proposalId)
  assert.equal(attempted.length, 2)
  assert.deepEqual(attempted[0].action, restricted
    ? { kind: 'simulate', constraints: ['avoid_saturday'] }
    : { kind: 'diagnose_and_simulate' })
  assert.deepEqual(attempted[1], attempted[0], 'Reintentar conserva la acción y el ámbito de la simulación')
  if (restricted) {
    assert.ok(turn.options.length > 0)
    assert.ok(turn.options.every(option => option.patches.every(patch => patch.allowSaturday !== true)))
  }
}
