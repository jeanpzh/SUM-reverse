import assert from 'node:assert/strict'
import {
  assistantButton, assistantDialog, assistantQuestion, assistantTurnEndpoint, json, response,
} from '../planning-audit/helpers.mjs'

const input = assistantQuestion
const send = page => assistantButton(page, 'Enviar consulta')
const stop = page => assistantButton(page, 'Detener análisis')
const retry = page => assistantButton(page, 'Reintentar')
const conversation = page => assistantDialog(page).getByLabel('Conversación del asistente de planificación', { exact: true })
const messages = (page, author) => conversation(page).locator(`[data-slot="message"][data-role="${author}"]`)
const answers = page => messages(page, 'assistant').and(page.locator('[data-message-state="done"]'))
const endpoint = `**${assistantTurnEndpoint}`
const loadQuestion = '¿Cuál es la carga lectiva máxima?'
const ordinaryPrompt = '¿Carga máxima docente ordinario?'
const contractedPrompt = '¿Carga máxima docente contratado?'

async function ask(page, question) {
  const reply = response(page, assistantTurnEndpoint)
  await input(page).fill(question)
  await send(page).click()
  return reply
}

async function choose(page, label) {
  const reply = response(page, assistantTurnEndpoint)
  await assistantButton(page, label).click()
  return reply
}

export const chatScenarios = [
  ['chat-real-response-and-scope', async ({ page }) => {
    const calls = []
    page.on('request', request => {
      if (new URL(request.url()).pathname.endsWith(assistantTurnEndpoint)) calls.push(request.postDataJSON())
    })
    assert.deepEqual(calls, [])
    const result = await json(await ask(page, loadQuestion))
    await answers(page).waitFor()
    assert.equal(calls[0].normativeScope.facultyId, 'FISI')
    assert.equal(calls[0].normativeScope.teacherType, 'unknown')
    assert.equal(result.question, loadQuestion)
    assert.equal(result.source.mode, 'autonomous-deterministic')
    assert.equal(result.source.fallbackReason, 'disabled')
    assert.deepEqual(result.citations, [])

    await assistantButton(page, 'Nueva conversación').click()
    assert.equal(await answers(page).count(), 0)
    const ordinary = await json(await choose(page, ordinaryPrompt))
    assert.deepEqual(calls[1].action, { kind: 'load_cap', teacherType: 'ordinario' })
    assert.equal(calls[1].previousTurns, undefined)
    assert.ok(ordinary.citations.length > 0)
    await assistantButton(page, /^\d+ fuentes?$/).click()
    await answers(page).getByRole('link').first().waitFor()
    assert.equal(calls.length, 2)
  }],
  ['chat-retry-resends-failed-turn', async ({ page }) => {
    const calls = []
    await page.route(endpoint, async route => {
      calls.push(route.request().postDataJSON())
      if (calls.length === 1) await route.abort()
      else await route.continue()
    })
    await input(page).fill('Pregunta sintética que fallará una vez')
    await send(page).click()
    await retry(page).waitFor()
    await input(page).fill('Borrador nuevo sin enviar')
    await retry(page).click()
    await answers(page).waitFor()
    assert.equal(calls.length, 2, 'Reintentar envía la consulta sin volver a pulsar Enviar')
    assert.deepEqual(calls[1], calls[0])
    assert.equal(await input(page).inputValue(), 'Borrador nuevo sin enviar')
    assert.equal(await messages(page, 'user').count(), 1, 'Reintentar actualiza el turno fallido')
  }],
  ['chat-double-submit-keeps-one-pending-request', async ({ page }) => {
    let count = 0
    const captured = page.waitForRequest(request => new URL(request.url()).pathname.endsWith(assistantTurnEndpoint))
    let release
    const gate = new Promise(resolve => { release = resolve })
    await page.route(endpoint, async route => {
      count++
      await gate
      await route.continue()
    })
    try {
      await input(page).fill('Consulta sintética con doble envío por teclado')
      await input(page).press('Enter')
      await stop(page).waitFor()
      await captured
      await input(page).fill('Segundo envío mientras el primero sigue pendiente')
      await input(page).press('Enter')
      assert.equal(await assistantDialog(page).getByText('Consulta detenida', { exact: true }).count(), 0)
      assert.equal(count, 1)
    } finally {
      release()
    }
    await answers(page).waitFor()
    assert.equal(await messages(page, 'user').count(), 1)
    assert.equal(count, 1)
  }],
  ['chat-mouse-double-click-keeps-turn-and-deliberate-stop', async ({ page }) => {
    let count = 0
    let releaseFirst
    const firstTurn = new Promise(resolve => { releaseFirst = resolve })
    let captureSecond
    const secondTurn = new Promise(resolve => { captureSecond = resolve })
    await page.route(endpoint, async route => {
      count++
      if (count === 1) {
        await firstTurn
        await route.continue()
      } else {
        captureSecond(route)
      }
    })
    await input(page).fill('Consulta sintética enviada con doble clic')
    try {
      await send(page).dblclick({ delay: 100 })
      assert.equal(await stop(page).isVisible(), true, 'El doble clic conserva el turno pendiente')
    } finally {
      releaseFirst()
    }
    await answers(page).waitFor()
    assert.equal(await messages(page, 'user').count(), 1)
    assert.equal(count, 1)

    await input(page).fill('Segunda consulta sintética para detener')
    await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname.endsWith(assistantTurnEndpoint)),
      input(page).press('Enter'),
    ])
    const heldSecond = await secondTurn
    await stop(page).click()
    await assistantDialog(page).getByText('Consulta detenida', { exact: true }).waitFor()
    await heldSecond.abort().catch(() => {})
    assert.equal(count, 2)
  }],
  ['chat-http-error-recovers-on-retry', async ({ page }) => {
    let count = 0
    await page.route(endpoint, async route => {
      count++
      if (count === 1) {
        await route.fulfill({ status: 503, json: { error: { code: 'SYNTHETIC_UNAVAILABLE', message: 'Motor sintético no disponible' } } })
      } else await route.continue()
    })
    await input(page).fill('Consulta sintética con error HTTP')
    await send(page).click()
    await assistantDialog(page).getByText('Motor sintético no disponible', { exact: true }).waitFor()
    await retry(page).click()
    await answers(page).waitFor()
    assert.equal(count, 2)
  }],
  ['chat-cancel-allows-a-new-query', async ({ page }) => {
    let held
    let arrived
    const captured = new Promise(resolve => { arrived = resolve })
    await page.route(endpoint, route => { held = route; arrived() })
    await input(page).fill('Consulta sintética cancelada')
    await send(page).click()
    await captured
    await stop(page).press('Enter')
    const stopped = assistantDialog(page).getByText('Consulta detenida', { exact: true })
    await stopped.waitFor()
    await held.abort().catch(() => {})
    await page.unroute(endpoint)
    const result = await json(await ask(page, 'Nueva pregunta después de cancelar'))
    assert.equal(result.question, 'Nueva pregunta después de cancelar')
    await answers(page).waitFor()
    assert.equal(await stopped.count(), 1)
  }],
  ['chat-rejects-mismatched-response', async ({ page }) => {
    await page.route(endpoint, async route => {
      const original = await route.fetch()
      const body = await json(original)
      await route.fulfill({ response: original, json: { ...body, question: 'Pregunta sintética distinta' } })
    })
    await input(page).fill('Pregunta sintética original')
    await send(page).click()
    await assistantDialog(page).getByText('Respuesta de otra pregunta', { exact: true }).waitFor()
    await retry(page).waitFor()
    assert.equal(await answers(page).count(), 0)
  }],
  ['chat-default-date-and-mobile-history', async ({ page }) => {
    const sent = await ask(page, loadQuestion)
    const expectedDate = await page.evaluate(() => {
      const now = new Date()
      return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, '0')).join('-')
    })
    assert.equal(sent.request().postDataJSON().normativeScope.asOf, expectedDate)
    const result = await json(sent)
    await answers(page).waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await answers(page).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await assistantButton(page, 'Cerrar asistente').click()
    await assistantDialog(page).waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: 'Abrir asistente', exact: true }).click()
    await answers(page).waitFor()
    assert.equal(await answers(page).count(), 1)
    assert.ok((await answers(page).innerText()).includes(result.answer))
  }],
  ['chat-normative-gap-offers-explicit-regime-requery', async ({ page }) => {
    const first = await choose(page, contractedPrompt)
    assert.equal(first.request().postDataJSON().normativeScope.teacherType, 'unknown')
    const ambiguous = await json(first)
    assert.equal(ambiguous.normativeStatus, 'not-determined')
    const second = await choose(page, '¿Y para un docente ordinario?')
    const sent = second.request().postDataJSON()
    assert.deepEqual(sent.action, { kind: 'load_cap', teacherType: 'ordinario' })
    assert.equal(sent.normativeScope.teacherType, 'unknown', 'La acción del turno no cambia el ámbito base')
    const result = await json(second)
    assert.ok(result.citations.length > 0)
    await assistantButton(page, /^\d+ fuentes?$/).waitFor()
  }],
  ['chat-suggestion-sends-explicit-regime', async ({ page }) => {
    const ordinary = await json(await choose(page, ordinaryPrompt))
    assert.ok(ordinary.citations.length > 0)
    const reply = await choose(page, '¿Y para un docente contratado?')
    const request = reply.request().postDataJSON()
    assert.deepEqual(request.action, { kind: 'load_cap', teacherType: 'contratado' })
    const result = await json(reply)
    assert.equal(result.normativeStatus, 'not-determined')
    assert.deepEqual(result.citations, [])
    await answers(page).last().waitFor()
    await assistantButton(page, '¿Y para un docente ordinario?').waitFor()
  }],
]
