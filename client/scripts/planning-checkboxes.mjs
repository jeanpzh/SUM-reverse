export async function setPlanningCheckbox(locator, checked = true) {
  const current = await locator.getAttribute('aria-checked')
  if (current === null) throw new Error('Expected a Radix planning checkbox')
  if ((current === 'true') !== checked) await locator.click()
}

export async function isPlanningCheckboxChecked(locator) {
  const current = await locator.getAttribute('aria-checked')
  if (current === null) throw new Error('Expected a Radix planning checkbox')
  return current === 'true'
}

const OBSERVED_OFFER_BUTTON = /Seleccionar los .* cursos con demanda observada/

// The catalog preselects the courses with observed 2026-2 demand; the summary button appears only after clearing it.
export async function waitForPlanningCatalog(page, timeout = 45000) {
  await page.getByText(/^\d+ cursos seleccionados$/).first().waitFor({ timeout })
}

export async function selectObservedOfferCourses(page) {
  const button = page.getByRole('button', { name: OBSERVED_OFFER_BUTTON })
  if (await button.isVisible()) await button.click()
}

// Call from the Cursos view (no filters) before building a single-course scenario.
export async function clearCourseSelection(page) {
  const button = page.getByRole('button', { name: 'Deseleccionar cursos visibles', exact: true })
  if (await button.isEnabled()) await button.click()
}
