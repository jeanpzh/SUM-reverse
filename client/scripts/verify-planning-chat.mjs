// Own synthetic stack only (SUM_REDESIGN_BASE); never an operator or snapshot server.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
if (process.env.SUM_REDESIGN_SYNTHETIC !== '1') throw new Error('Own synthetic stack required')
const base = new URL(process.env.SUM_REDESIGN_BASE || 'http://127.0.0.1:5746')
if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.pathname !== '/' || base.username || base.password || base.search || base.hash) throw new Error('Dedicated loopback origin required')
const browser = await chromium.launch()
const page = await browser.newPage({viewport:{width:1440,height:900}})
const errors = []
const calls = []
page.on('pageerror', (error) => errors.push(error.message))
page.on('request', (request) => {if (request.url().includes('/normativa/consultas')) calls.push(request.url())})
const evidence = resolve(process.env.SUM_REDESIGN_EVIDENCE || '../evidence/local/planning-chat-2026-11-09')
await mkdir(evidence,{recursive:true})
const results = []
const check = async (id, run) => {await run(); results.push(id); console.log(`PASS ${id}`)}
try {
  await page.goto(`${base.origin}/local/programacion-academica`, {waitUntil:'networkidle'})
  const panel = page.getByRole('dialog',{name:'Asistente normativo',exact:true})
  const shell = page.locator('.planning-copilot')
  const toggle = page.locator('#planning-toggle-chat')
  const input = page.getByLabel('Pregunta normativa',{exact:true})
  const handle = page.getByRole('button',{name:'Mover asistente con las flechas'})
  const pill = page.getByRole('button',{name:'Abrir asistente normativo',exact:true}).and(shell.getByRole('button'))
  const settledCorner = async corner => {
    await page.waitForFunction(expected => {
      const shell = document.querySelector('.planning-copilot')
      if (shell?.dataset.corner !== expected) return false
      const rect = shell.getBoundingClientRect()
      const bounds = shell.parentElement.getBoundingClientRect()
      const rtl = getComputedStyle(shell).direction === 'rtl'
      const right = expected.endsWith('-end') !== rtl
      return Math.abs(right ? rect.right - bounds.right : rect.left - bounds.left) < 1 &&
        Math.abs(expected.startsWith('top-') ? rect.top - bounds.top : rect.bottom - bounds.bottom) < 1
    }, corner)
  }
  await check('opens-on-demand-and-workspace-stays-interactive',async () => {
    await panel.waitFor({state:'hidden'})
    const workspace = page.locator('.planning-workspace__content')
    const width = (await workspace.boundingBox()).width
    await toggle.click()
    await panel.waitFor()
    assert.equal(await panel.getAttribute('aria-modal'),'false')
    assert.equal(await input.evaluate(el=>el === document.activeElement),true)
    assert.equal((await workspace.boundingBox()).width,width)
    await page.getByRole('button',{name:'Ver mis propuestas guardadas'}).click()
    const proposals = page.getByRole('dialog',{name:'Mis propuestas'})
    await proposals.waitFor()
    await page.keyboard.press('Escape')
    await proposals.waitFor({state:'hidden'})
    assert.equal(await panel.isVisible(),true)
    assert.equal(calls.length,0)
  })
  await check('keyboard-corners-and-reduced-motion',async () => {
    await page.emulateMedia({reducedMotion:'reduce'})
    await settledCorner('bottom-end')
    await handle.focus()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowLeft')
    await settledCorner('top-start')
    assert.equal(await handle.evaluate(el=>el === document.activeElement),true)
    assert.ok(await shell.evaluate(el => getComputedStyle(el).transitionDuration
      .split(',').every(duration => parseFloat(duration) <= 0.00002)))
    await shell.evaluate(el => { el.parentElement.dir = 'rtl' })
    await page.keyboard.press('ArrowLeft')
    await settledCorner('top-end')
    await shell.evaluate(el => el.parentElement.removeAttribute('dir'))
    await page.keyboard.press('ArrowDown')
    await settledCorner('bottom-end')
    await page.emulateMedia({reducedMotion:'no-preference'})
  })
  await check('mouse-drag-and-velocity-snap',async () => {
    let bar = await handle.boundingBox()
    const original = await shell.boundingBox()
    let x = bar.x + bar.width / 2
    let y = bar.y + bar.height / 2
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(x-70,y-50,{steps:3})
    const moved = await shell.boundingBox()
    assert.ok(Math.abs(moved.x - (original.x - 70)) < 2)
    assert.ok(Math.abs(moved.y - (original.y - 50)) < 2)
    await page.mouse.move(x-780,y-310,{steps:10})
    await new Promise(resolve => setTimeout(resolve,110))
    await page.mouse.up()
    await settledCorner('top-start')

    await handle.press('ArrowRight')
    await settledCorner('top-end')
    bar = await handle.boundingBox()
    x = bar.x + bar.width / 2
    y = bar.y + bar.height / 2
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(x-265,y,{steps:10})
    await new Promise(resolve => setTimeout(resolve,100))
    await page.mouse.move(x-440,y)
    const flickStart = await shell.boundingBox()
    assert.ok(flickStart.x + flickStart.width / 2 > 720)
    await page.mouse.up()
    await settledCorner('top-start')
    await handle.press('ArrowRight')
    await handle.press('ArrowDown')
    await settledCorner('bottom-end')
  })
  await check('pending-pill-follows-real-answer-and-restores-focus',async () => {
    let release
    const waiting = new Promise(resolve => { release = resolve })
    const endpoint = '**/normativa/consultas'
    await page.route(endpoint,async route => {
      await waiting
      await route.continue()
    })
    try {
      await input.fill('¿Cuál es la carga docente máxima?')
      await input.press('Shift+Enter')
      assert.ok((await input.inputValue()).endsWith('\n'))
      assert.equal(calls.length,0)
      const response = page.waitForResponse(r => r.url().includes('/normativa/consultas'))
      await input.press('Enter')
      await panel.getByRole('button',{name:'Cancelar consulta'}).waitFor()
      await input.press('Escape')
      await panel.waitFor({state:'hidden'})
      await pill.waitFor()
      assert.equal(await pill.evaluate(el=>el === document.activeElement),true)
      assert.equal(await shell.getByRole('status').textContent(),'Consultando fuentes…')
      release()
      const result = await response
      assert.equal(result.status(),200)
      const lastLine = (await result.json()).answer.split('\n').map(line=>line.trim()).filter(Boolean).at(-1)
      await shell.getByRole('status').filter({hasText:lastLine}).waitFor()
      assert.equal(await shell.getByRole('status').textContent(),lastLine)
      await page.screenshot({path:`${evidence}/chat-pill.png`})
      await pill.press('Space')
      await panel.waitFor()
      assert.equal(await input.evaluate(el=>el === document.activeElement),true)
      await page.getByRole('region',{name:'Respuesta normativa'}).waitFor()
      assert.equal(await page.locator('[data-slot=message-scroller-item]').count(),1)
    } finally {
      release()
      await page.unroute(endpoint)
    }
  })
  await check('close-reopen-narrow-layout-and-context-reset',async () => {
    await panel.getByRole('button',{name:'Cerrar asistente',exact:true}).click()
    await panel.waitFor({state:'hidden'})
    assert.equal(await toggle.evaluate(el=>el === document.activeElement),true)
    await toggle.press('Enter')
    await panel.waitFor()
    for (const viewport of [{width:720,height:450},{width:390,height:844}]) {
      await page.setViewportSize(viewport)
      await settledCorner('bottom-end')
      const box = await panel.boundingBox()
      assert.ok(box.x >= 0 && box.y >= 0 && box.x+box.width <= viewport.width && box.y+box.height <= viewport.height)
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth > innerWidth),false)
      assert.equal(await page.locator('[data-slot=message-scroller-item]').count(),1)
    }
    await page.getByText('Contexto · FISI',{exact:false}).click()
    await page.getByLabel('Régimen docente').selectOption('ordinario')
    assert.equal(await page.locator('[data-slot=message-scroller-item]').count(),0)
    const heights = await panel.evaluate(el => Object.fromEntries([
      '.planning-copilot__header', '.planning-chat__context', '.planning-chat__filters',
      '[data-slot=message-scroller-viewport]', '.planning-chat__composer',
    ].map(selector => [selector, el.querySelector(selector).getBoundingClientRect().height])))
    assert.ok(heights['[data-slot=message-scroller-viewport]'] > 80, JSON.stringify(heights))
    await page.getByText('Contexto · FISI',{exact:false}).click()
    await page.screenshot({path:`${evidence}/chat-mobile.png`})
  })
  await check('transport-error-and-retry',async () => {
    await page.route('**/normativa/consultas',route => route.abort())
    await page.getByLabel('Pregunta normativa',{exact:true}).fill('¿Qué norma aplica a la carga lectiva?')
    await page.getByRole('button',{name:'Enviar consulta',exact:true}).click()
    await page.getByRole('button',{name:'Reintentar consulta normativa'}).waitFor()
    await panel.getByRole('button',{name:'Minimizar asistente'}).click()
    assert.equal(await shell.getByRole('status').textContent(),'No se pudo responder')
    await pill.press('Enter')
    const before = calls.length
    await page.getByRole('button',{name:'Reintentar consulta normativa'}).click()
    // Retry resends the same failed turn; it does not copy the question back into the draft.
    await page.waitForFunction(() => document.querySelectorAll('[data-slot=message-scroller-item]').length >= 1)
    await page.getByRole('button',{name:'Reintentar consulta normativa'}).waitFor()
    assert.equal(calls.length, before + 1)
    assert.equal(await page.getByLabel('Pregunta normativa',{exact:true}).inputValue(),'')
    await page.unroute('**/normativa/consultas')
  })
  await check('cancel-pending-query',async () => {
    let held
    await page.route('**/normativa/consultas',route => {held=route})
    await page.getByLabel('Pregunta normativa',{exact:true}).fill('¿Qué carga lectiva corresponde?')
    await page.getByRole('button',{name:'Enviar consulta',exact:true}).click()
    await page.getByRole('button',{name:'Cancelar consulta',exact:true}).waitFor()
    await page.getByRole('button',{name:'Cancelar consulta',exact:true}).click()
    await page.getByText('Consulta cancelada.',{exact:true}).waitFor()
    if (held) await held.abort().catch(() => {})
    await page.unroute('**/normativa/consultas')
  })
  assert.deepEqual(errors,[])
} finally {
  await writeFile(`${evidence}/acceptance.json`,JSON.stringify({source:`Own local synthetic stack at ${base.origin}; injected transport error`,results,errors},null,2))
  await browser.close()
}
