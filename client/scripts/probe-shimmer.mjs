import { chromium } from 'playwright'
const browser = await chromium.launch({ args: ['--no-sandbox'], executablePath: process.env.CHROME })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
let release
const held = new Promise((r) => { release = r })
await page.route('**/catalogo', async (route) => { await held; await route.continue() })
await page.goto('http://127.0.0.1:5436/local/programacion-academica?etapa=preparacion&vista=cursos', { waitUntil: 'commit' })
await page.waitForTimeout(2500)
const snap = async (tag) => {
  const m = await page.evaluate(() => {
    const h = (s) => { const e = document.querySelector(s); return e ? Math.round(e.getBoundingClientRect().height) : null }
    return {
      docH: document.documentElement.scrollHeight,
      routeStatus: document.querySelector('.route-status')?.textContent ?? null,
      fetchLoading: h('.planning-fetch-loading'),
      panel: h('.academic-scheduling__panel'),
      tableWrapper: h('.academic-preparation__table-wrapper'),
      text: /Cargando información/.test(document.body.innerText),
    }
  })
  console.log(tag, JSON.stringify(m))
  await page.screenshot({ path: `/tmp/probe-${tag}.png` })
}
await snap('loading')
release()
await page.waitForSelector('.academic-preparation__table-wrapper')
await page.waitForTimeout(800)
await snap('loaded')
await browser.close()
