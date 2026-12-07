// Utility means measured regenerated coverage, not a new proposal ID alone.
import assert from 'node:assert/strict'
import {mkdir,writeFile} from 'node:fs/promises'
import {resolve} from 'node:path'
import {chromium} from 'playwright'
import {clearCourseSelection,setPlanningCheckbox} from './planning-checkboxes.mjs'
import {
 api,applyAssistantOption,assistantDialog,assistantOptions,assistantTurnEndpoint,
 generate,response,json,save,resume,closeChat,nav,resolveWithAssistant,
} from './planning-audit/helpers.mjs'
if(process.env.SUM_REDESIGN_SYNTHETIC!=='1')throw new Error('Owned synthetic stack required')
const base=new URL(process.env.SUM_REDESIGN_BASE)
if(base.protocol!=='http:'||base.hostname!=='127.0.0.1'||base.pathname!=='/'||base.search||base.hash||base.username||base.password)throw new Error('Owned loopback origin required')
const evidence=resolve(process.env.SUM_REDESIGN_EVIDENCE)
await mkdir(evidence,{recursive:true})
const browser=await chromium.launch()
const page=await browser.newPage({viewport:{width:1440,height:1000}})
page.setDefaultTimeout(15000);page.setDefaultNavigationTimeout(45000)
const generationRequests=[]
page.on('request',r=>{if(r.method()==='POST'&&new URL(r.url()).pathname.endsWith('/v1/propuestas'))generationRequests.push(r.postDataJSON())})
const errors=[],observed={source:'Actual UI -> own synthetic NestJS/Python; no model calls or transport mocking'}
page.on('pageerror',e=>errors.push(e.message))
const coverage=p=>{
 const assigned=new Map()
 for(const a of p.assignments)assigned.set(a.sectionId,(assigned.get(a.sectionId)||0)+1)
 const pending=new Set(p.pending.map(p=>p.sectionId))
 return {components:p.counts.scheduledSessions,required:p.counts.requiredSessions,completeSections:p.sections.filter(s=>assigned.has(s.sectionId)&&!pending.has(s.sectionId)).length,totalSections:p.counts.sections,pendingComponents:p.pending.length,status:p.status}
}
try{
 await page.goto(`${base.origin}/local/programacion-academica`,{waitUntil:'networkidle'})
 await page.locator('#planning-page-title').waitFor({timeout:45000})
 const constrained=process.env.SUM_ASSISTANT_CASES==='advisor-policy-window-complete'
 if(constrained){
  await closeChat(page)
  const catalog=await json(await page.request.get(`${base.origin}${api}/catalogo`))
  const course=catalog.courses.find(c=>c.cycle>=7&&c.planningPatterns?.some(p=>p.weeklySessions.reduce((sum,s)=>sum+s.durationMinutes,0)>240))
  assert.ok(course,'Reviewed synthetic catalog needs a senior continuous block longer than the normal evening window')
  const pattern=course.planningPatterns.find(p=>p.weeklySessions.reduce((sum,s)=>sum+s.durationMinutes,0)>240)
  await nav(page,'preparacion','cursos')
  await clearCourseSelection(page)
  await setPlanningCheckbox(page.getByRole('checkbox',{name:`Seleccionar ${course.courseId}`,exact:true}))
  await page.getByLabel(`Demanda ${course.courseId}`,{exact:true}).fill('1')
  await page.getByLabel(`Patrón ${course.courseId}`,{exact:true}).selectOption(pattern.id)
  observed.scenario={kind:'single-course-window-bottleneck',courseId:course.courseId}
 }
 const original=await generate(page,!constrained)
 observed.before=coverage(original)
 const requested=response(page,assistantTurnEndpoint)
 await resolveWithAssistant(page).click()
 const initial=await json(await requested)
 assert.equal(initial.proposalId,original.proposalId)
 assert.equal(initial.editVersion,original.editVersion)
 const selected=initial.options.find(option=>
  !option.requiresAuthorization &&
  option.patches.some(patch=>patch.kind==='enable_planning_window'&&patch.allowAfternoon&&patch.allowSaturday) &&
  option.impact.projectedScheduledSessions>observed.before.components &&
  option.impact.projectedCompleteSections>observed.before.completeSections)
 assert.ok(selected,`Se requiere un escenario seguro que mejore la cobertura: ${JSON.stringify(initial.options.map(option=>option.label))}`)
 observed.simulation=selected.impact
 observed.patches=selected.patches
 const panel=assistantDialog(page)
 const card=assistantOptions(page).filter({has:page.getByRole('heading',{name:selected.label,exact:true})})
 if(selected!==initial.options[0])await panel.getByText(/^\d+ alternativas? más$/).click()
 await card.getByLabel(/^Impacto verificado:/).waitFor()
 const apply=applyAssistantOption(card)
 await page.screenshot({path:resolve(evidence,'verified-scenario.png')})
 assert.equal(await apply.isEnabled(),true)
 assert.equal(generationRequests.length,1,'La simulación no regenera la propuesta por sí sola')
 const regenerated=response(page,'/propuestas')
 await apply.click()
 const regen=await regenerated
 const actual=await json(regen)
 observed.after=coverage(actual)
 observed.appliedRequest={planningPolicy:regen.request().postDataJSON().planningPolicy,deliveryModes:[...new Set(regen.request().postDataJSON().demands.map(d=>d.deliveryMode))]}
 observed.changedTeacherLoads=generationRequests[1].resources.teachers.filter(t=>generationRequests[0].resources.teachers.find(p=>p.id===t.id)?.maxWeeklyMinutes!==t.maxWeeklyMinutes).map(t=>t.id)
 assert.deepEqual(observed.changedTeacherLoads,[],'Safe window/delivery recommendations must not raise teacher load')
 observed.gain={components:observed.after.components-observed.before.components,completeSections:observed.after.completeSections-observed.before.completeSections}
 await card.getByRole('button',{name:'Ver horario',exact:true}).click()
 await panel.waitFor({state:'hidden'})
 await page.locator('.planning-status-bar').waitFor()
 observed.visibleOutcome=await page.locator('[data-advisor-outcome]').count()
 await page.screenshot({path:resolve(evidence,'actual-regenerated.png')})
 const drafts=await json(await page.request.get(`${base.origin}${api}/borradores`))
 assert.equal(drafts.items.length,0,'Applying does not implicitly save')
 assert.equal(observed.appliedRequest.planningPolicy.allowAfternoon,true)
 assert.equal(observed.appliedRequest.planningPolicy.allowSaturday,true)
 for(const patch of selected.patches.filter(patch=>patch.kind==='change_delivery_mode')){
  for(const courseId of patch.courseIds){
   assert.ok(generationRequests[1].demands.some(demand=>demand.courseId===courseId&&demand.deliveryMode===patch.deliveryMode))
  }
 }
 if(constrained){assert.equal(actual.status,'complete');assert.equal(actual.pending.length,0)}
 assert.ok(observed.gain.components>0,'These synthetic safe recommendations must improve actual coverage')
 assert.ok(observed.gain.completeSections>0,'Actual complete sections must increase')
 const {draft}=await save(page,`Consejero utilidad sintética ${Date.now()}`)
 await page.reload({waitUntil:'networkidle'});await page.locator('#planning-page-title').waitFor({timeout:45000});await closeChat(page)
 const restored=await resume(page,draft)
 assert.deepEqual(coverage(restored.proposal),observed.after)
 observed.persisted=true
 assert.equal(observed.visibleOutcome,1,'Show actual measured gain after regeneration')
 assert.deepEqual(errors,[])
 console.log('PASS advisor utility: valid selection -> simulation -> apply -> real gain -> explicit save -> resume')
}catch(error){observed.failure=error.message;console.log(`FAIL ${error.message}`);process.exitCode=1}
finally{observed.errors=errors;await writeFile(resolve(evidence,'utility.json'),JSON.stringify(observed,null,2));await browser.close()}
