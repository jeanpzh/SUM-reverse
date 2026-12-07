# Plan 008: Cierre de riesgos medios y escalado a otras escuelas y planes de estudio

Fecha: 2026-12-07. Base: rama `perf/live-normative-rag` en `d0bf119` (PR #52 abierto).
Producto: planificación académica interna `/local/programacion-academica`.

## Estado

| Fase | Tickets | Responsable | Estado |
|---|---|---|---|
| 0 · Antes del 10-12-2026 | R0 (prueba de regresión), A1, A2, B1; A3 parcial adelantado (filtro de correo, teléfono y DNI) | Equipo del prototipo | DONE (local-only) |
| 1 · Compuerta 4 (antes de datos reales) | A3 (resto: corpus de prompt injection y códigos docentes), A4–A7, B2–B7 | Equipo técnico adoptante | TODO |
| 2 · Compuerta 3/5 (antes del periodo y del piloto) | B8–B10 y condiciones institucionales | Dirección de Escuela, Jefaturas, Oficina de TI, Comité | TODO |

Valores de estado: TODO | IN PROGRESS | DONE | BLOCKED (motivo en una línea) | REJECTED (justificación).

Solo la Fase 0 tiene al equipo actual como responsable. Las fases 1 y 2 son **condiciones previas a un eventual piloto** y pertenecen a roles institucionales. Coinciden con las compuertas de la tabla 6.6 del informe de gobernanza. No llevan fechas posteriores al cierre del proyecto.

### Resultado de la Fase 0

| Ticket | Evidencia local |
|---|---|
| R0 | [Regresión del motor](../planning-engine/test_solver_scale.py) construida con el agregado 2026-2 y recursos sintéticos. Reproduce 105/121, 120/121 y 121/121 secciones completas en los tres escenarios del plan. |
| A1 | La [tabla](../client/src/screens/PlanningSectionsTable.tsx) muestra la causa por sección pendiente o parcial. El [inspector](../client/src/screens/PlanningInspector.tsx) muestra los componentes afectados y qué opciones evaluar. |
| A2 | El [Compose base](../compose.planning.yaml) configura el modo determinista sin credenciales. El [archivo adicional de Bedrock](../compose.planning-bedrock.yaml) monta la credencial cuando se configura el proveedor explícitamente. Se verificó la respuesta determinista del motor con el entorno de Compose y la selección de Bedrock con un doble de prueba. INC-01 sigue pendiente para probar el paquete Docker completo. |
| A3 (parcial) | `redact_contact_pii` en [privacy.py](../planning-engine/assistant/privacy.py) reemplaza correo, móvil peruano y DNI de 8 dígitos antes de pseudonimizar nombres; los códigos de 8 dígitos del catálogo (cursos y secciones) se conservan. Pruebas en [test_assistant_privacy.py](../planning-engine/test_assistant_privacy.py). Falta el corpus adversarial de prompt injection (R19). |
| B1 | El generador y el validador TS reutilizan la misma clave. Python aplica la misma regla en la búsqueda, la preservación y CP-SAT. Las pruebas con escuelas y planes sintéticos incluyen conflictos reales de docente y aula. |

El informe actualiza R06, R25, las condiciones de las Compuertas 1 y 4 y la sección de arquitectura. Ambos riesgos conservan la banda Medio; R06 baja de 2×4=8 a 1×5=5 con el filtro de A3 y el modo disabled por defecto. La [aceptación en navegador](../evidence/local/planning-phase0-2026-12-07/acceptance.json) registra 9 de 9 verificaciones. Los perfiles de otras escuelas, la oferta del plan 2023 y sus equivalencias siguen pendientes de validación institucional.

Pasaron la compilación y el lint del cliente y el backend, 330 pruebas de datos del cliente, 370 del backend, 361 del motor (3 omitidas) y 111 de contratos, Compose y reglas del repositorio. La suite Playwright completó sus 9 verificaciones en el entorno sintético React → NestJS → Python, incluida la causa en la tabla y el inspector. La verificación se limitó al producto interno local.

## Conclusión

El plan aborda dos frentes que comparten el mismo código.

1. **Riesgos medios.** La tabla 3.3 tiene 25 riesgos con residual Medio. El equipo puede trabajar 7 en el repositorio (A1–A7). Otros 8 dependen de datos o parámetros de la facultad. Los demás son puramente institucionales o se quedan en Medio por diseño (R01, R07, impacto 5).
2. **Escalado.** El motor y los contratos están fijados a una sola escuela (`SISTEMAS`), un plan (`PLAN-2018`), un periodo objetivo (`2027-I`) y una facultad (`FISI`). Para planificar otras escuelas de la FISI y otro plan de estudios hay que hacer tres cosas:
   - cambiar el ámbito de planificación a **facultad + periodo**;
   - convertir escuela y plan en **atributos de cada curso y sección**;
   - mantener **una única resolución con docentes y ambientes compartidos**.

   El ítem urgente es de corrección, no de refactor. La clave de cohorte `(ciclo, ordinal)` haría chocar, sin motivo, a Sistemas ciclo 3 con Software ciclo 3, y al plan 2018 ciclo 1 con el plan 2023 ciclo 1 (B1).

## Reglas para cada ejecutor (repetir en cada brief)

- **Frontera de datos privados.** `datos-reales/` está prohibido para todo agente y subagente. No se lee, lista, busca, copia, adjunta, registra ni edita. Tampoco se inspecciona por vías indirectas: respuestas del backend o frontend, navegador, REA, MCP, cachés o logs. No arranques servidores con `MATRICULA_SNAPSHOT_DIR` privado ni ejecutes generadores sobre insumos privados. Si hace falta reproducir algo, usa datos sintéticos.
- **Dirección de diseño.** `/local/programacion-academica` no replica el SUM. Sigue [docs/design-direction.md](../docs/design-direction.md) y [GLOSSARY.md](../GLOSSARY.md), en español y para operadores de la UNMSM. No toques pantallas de estudiante del SUM. Si un ticket roza una pantalla replicada, se preserva su fidelidad (`DESIGN.md`, `--sum-*`).
- **Reutiliza antes de crear.** Extiende los contratos de `shared/`, los validadores de frontera, los componentes y los módulos backend existentes. Las reglas académicas son configurables por facultad y periodo. Un valor desconocido se declara como brecha explícita (`gap`), nunca como valor por defecto silencioso hacia Sistemas-2018.
- **Herramientas.** Inicializa CodeGraph (con la exclusión de `datos-reales/`) y RTK si faltan. Consulta CodeGraph antes de grep o de leer archivos.
- **Git.** No hagas commit, stash ni reset salvo que el operador lo pida. PR #52 sigue abierto en esta rama.
- **Honestidad de evidencia.** Todo resultado de este plan es `local-only` y sintético. Un ticket terminado **no** autoriza a escribir "baja a A" en el informe. La redacción permitida es "control implementado localmente; la rebaja residual queda sujeta a la verificación de la Compuerta N".

## Comandos

```bash
cd client && npm run test:data && npx tsc --noEmit        # cliente
node --test shared/*.test.mjs                              # contratos compartidos
cd backend && npx jest <spec>                              # backend (solo specs afectadas)
planning-engine/.venv/bin/pytest planning-engine/<test>    # motor
node --test scripts/repo-guardrails.test.mjs               # invariantes del repo
```

La máquina es una t3.large, así que se ejecutan solo las suites afectadas. Los scripts Playwright y la integración React → NestJS se reportan aparte, y se dice si se ejecutaron o no.

---

## R0 · Prueba de regresión reproducible (Fase 0, prerrequisito de B1–B4)

Las cifras 105/121, 120/121 y 121/121 se midieron con archivos temporales que no están en el repositorio. Un ejecutor nuevo no puede reproducirlas.

**Cambio.**
- Agrega un test (pytest del motor, o spec backend que llame al motor) que construya en tiempo de ejecución la solicitud de 121 secciones. Debe partir de `OBSERVED_AGGREGATE_2026_2_DATASET`, `resolveDefaultTargetCapacity` y `adaptSyntheticCatalog()`, todo ya versionado.
- El test fija los tres resultados: por defecto, con tarde y sábado, y con nombrados a 12 h.
- **No copies el JSON del escenario al repositorio.** Contiene los nombres de apariencia real de la semilla, que son justamente el problema de R13.

**Terminado.** El test pasa en local y cualquier cambio en esas tres cifras lo rompe.

---

## Parte A · Riesgos con residual Medio

### A.0 Clasificación de los 25 riesgos

| Grupo | Riesgos | Qué los cierra |
|---|---|---|
| Equipo, en el repositorio | R25, R06 (parcial), R19, R13, R03, R26, R02 | Tickets A1–A7 |
| Datos o parámetros de la facultad (Compuerta 3/4) | R09, R16, R27, R04, R17, R18, R28, R23 | Parte técnica en B2–B7; el dato real es institucional |
| Institucionales (Compuerta 5) | R22, R15, R20, R24, R08, R05, R29 | Dictamen, capacitación, benchmark, protocolo de corpus, evaluación de 65 tareas con LLM |
| Medio por naturaleza o por diseño | R14 (organizacional), R01, R07 (impacto 5) | Mantener los controles; no se espera rebaja |

R05 y R29 dependen de ejecutar la evaluación de 65 tareas con el LLM activo, lo que tiene costo y requiere decidir el modelo. Quedan en Compuerta 2.

### A1 · R25 Explicabilidad: por qué quedó pendiente cada sección (Fase 0)

**Estado actual.**
- El motor ya devuelve `diagnostics: Array<{ code, message, sessionIds }>` (`shared/programacion-academica-api.d.mts:67`) y `pending[]` con `sessionId` y `sectionId` (`:66`).
- La interfaz solo muestra una etiqueta global por código en `client/src/screens/PlanningStatusBar.tsx:14` ("Capacidad docente insuficiente", "Sin horario disponible").
- En la tabla de secciones, una sección pendiente solo dice "Por asignar" (`client/src/screens/PlanningSectionsTable.tsx:169-175`).

**Cambio.**
1. Agrega una función pura en `client/src/data/academicScheduling.ts`, `explainPendingSections(proposal)`. Une `pending[].sessionId` con `diagnostics[].sessionIds` y devuelve, por sección, sus causas con código, mensaje y componentes afectados. Un componente sin diagnóstico recibe la causa `UNEXPLAINED` y no se oculta.
2. En `PlanningSectionsTable` y en el inspector de sección, muestra la causa legible junto a "Por asignar".
3. **Destrabes como opciones, no como afirmaciones.** Ejemplo: "Posibles destrabes: habilitar tarde · ampliar carga a 12 h (Art. 7, requiere autorización)". Se derivan del código de causa con una tabla fija. Solo se escribe "se resuelve con X" cuando existe una simulación (dry-run) real que lo demuestre. Inventarlo crearía un riesgo nuevo de veracidad (R05).
4. Los textos van en español; el componente se toma de `client/src/components/ui/` y sigue la dirección de diseño.

**Pruebas.**
- Una sección con una causa.
- Una sección con varias causas.
- Un componente pendiente sin diagnóstico (`UNEXPLAINED`).
- Una propuesta completa, sin pendientes.
- Un `sessionId` de diagnóstico que no existe en `pending`: se ignora sin romper.
- Propuesta `invalid-input`.

**Terminado.** Cada sección pendiente muestra al menos una causa o `UNEXPLAINED`, y los tests de datos pasan.

**Informe.** Fila R25 de la tabla 3.3: "resumen por sección implementado localmente (commit X); verificación en Compuerta 4". El residual no cambia hasta esa verificación.

### A2 · R06 `disabled` por defecto (Fase 0, cierre parcial)

**Cambio.** En `compose.planning.yaml:25`, cambia `${SUM_LLM_PROVIDER:-bedrock_converse}` por `${SUM_LLM_PROVIDER:-disabled}`. Revisa `README`, `docs/deployment/` y los scripts que asumen Bedrock por defecto.

**Pruebas.**
- Con el valor por defecto, el motor responde en modo determinista.
- `SUM_LLM_PROVIDER=bedrock_converse` explícito sigue funcionando.
- Repo guardrails pasan.

**Terminado.** El valor por defecto es `disabled` en compose y en la documentación.

**Informe.** R06 sigue en Medio porque falta el filtro de PII en texto libre (A3). Actualiza la condición previa de la Compuerta 1 a "cumplida localmente".

### A3 · R19 y R06: filtro de PII en texto libre y pruebas adversarias (Fase 1; filtro de contacto adelantado a la Fase 0)

**Cambio.**
- Extiende `planning-engine/assistant/privacy.py` para detectar y enmascarar DNI (8 dígitos), correo, teléfono y códigos docentes en el texto libre del chat y de las observaciones, antes de cualquier llamada externa.
- Agrega un corpus sintético de prompt injection: instrucciones para ignorar reglas, exfiltrar alias o pedir escritura.

**Pruebas.**
- Casos positivos y negativos por patrón.
- Texto sin PII que no debe cambiar.
- Mezcla de PII con alias `DOCENTE_NNN`.
- Las inyecciones no producen salidas fuera de esquema.
- Propiedad Hypothesis: ninguna salida externa contiene un patrón PII.

**Terminado.** Las pruebas corren en CI.

**Informe.** R19 y R06: "control implementado localmente; verificación en Compuerta 4".

### A4 · R13 Semilla con seudónimos neutros (Fase 1)

**Alcance real (no es trivial).**
- `backend/src/matricula-regular/scenario-reference.seed.ts` tiene 165 apariciones de `nomDocente`.
- Esos nombres alimentan `teacherName` en `synthetic-catalog-adapter.ts:22-27`, `expanded-scenarios.ts`, las specs `expanded-scenarios.spec.ts` y `programacion-academica-catalog.spec.ts`, al menos 8 scripts y tests que comparan `teacherName`, y las capturas de evidencia.
- La semilla también alimenta los escenarios de matrícula del lado estudiante (`expanded-scenarios.ts`). Ahí cambia solo el **dato** (el nombre mostrado). La estructura, los estilos, los textos fijos y la navegación de las pantallas replicadas del SUM no se tocan, conforme a AGENTS.md.

**Cambio.**
- Genera seudónimos deterministas y neutros, por ejemplo "Docente Sintético 017", con una tabla de mapeo versionada dentro del propio seed. No uses nombres con apariencia real.
- Actualiza las aserciones.
- No regeneres capturas antiguas; deja una nota de que son previas al cambio.

**Pruebas.**
- Ningún nombre del seed coincide con el patrón "Nombre Apellido Apellido".
- El catálogo adaptado conserva el mismo número de docentes y asignaciones.
- `expanded-scenarios.spec.ts` y las comprobaciones del lado estudiante que muestran el nombre del docente pasan con los seudónimos.
- La privacidad del asistente sigue enmascarando.

**Terminado.** El grep de nombres antiguos en `backend/src` y `client/src` da cero.

### A5 · R03 Límite de sesiones consecutivas por docente (Fase 1)

**Cambio.** En `planning-engine/solver.py`, agrega una restricción opcional `maxConsecutiveMinutes` por docente. Para el prototipo es un parámetro de perfil (B2) con valor sintético editable. El valor real es un dato institucional y se marca como brecha mientras no exista. Replica la verificación en `backend/src/programacion-academica/schedule-validator.ts` con un nuevo código de violación.

**Pruebas.**
- Docente justo en el límite (válido).
- Docente con un minuto de más (violación).
- Pausa intermedia que reinicia el conteo.
- Restricción desactivada, para regresión.
- Propiedad: el validador TS y el solver coinciden.

### A6 · R26 Prioridad de cursos troncales (Fase 1)

**Cambio.**
- Agrega el atributo `priority: 'core' | 'standard'` al curso en el catálogo (B3).
- En la función objetivo del solver, da más peso a las secciones `core`, con el peso configurable en el perfil.
- La lista de cursos troncales es institucional. En el prototipo se marca con la fuente `local-only`.

**Pruebas.**
- Ante escasez de docentes, el solver deja pendiente antes una sección `standard` que una `core`.
- Sin escasez, el resultado no cambia (regresión de cobertura).

### A7 · R02 Registrar quién autorizó cada relajación (Fase 1)

**Cambio.** Al aplicar una relajación (tarde, sábado, carga Art. 7), el historial de la propuesta guarda `authorizedBy` (rol y actor), la fecha y la referencia normativa. Antes de diseñar, localiza con CodeGraph dónde se persiste el historial y la versión.

**Pruebas.**
- Aplicar sin `authorizedBy` se rechaza.
- El historial muestra al autorizador.
- El conflicto de versión (409) se mantiene.

---

## Parte B · Escalado a otras escuelas de la FISI y a otro plan de estudios

### B.0 Decisión de diseño (recomendada)

**Ámbito = facultad + periodo. Escuela y plan son atributos del curso y la sección. Una sola resolución con recursos compartidos.**

Por qué se descarta un espacio de trabajo por escuela:
- Los docentes de DACC y DAISW dictan en varias escuelas según su adscripción (informe, tabla 6.2).
- Los ambientes AP/NP son de toda la facultad.
- El tope del Art. 7 se aplica por docente, sumando todas las escuelas.

Resolver por escuela, una tras otra, produciría dos problemas:
- **Doble asignación.** Si no hay reservas, el mismo docente o aula queda asignado en dos escuelas.
- **Resultado inequitativo.** Si se usan reservas, el resultado depende de qué escuela se resuelve primero.

La resolución única permite además filtrar la vista por escuela o plan sin perder la coherencia global.

Alternativa aceptable solo si la escala lo impide: resolver por escuela con reservas explícitas de recursos compartidos y orden de resolución configurable. Debe documentarse como decisión del Comité, porque tiene efectos de equidad.

### B.1 Inventario de acoplamientos (lista de verificación)

| # | Acoplamiento | Ubicación | Destino |
|---|---|---|---|
| 1 | `schoolId !== 'SISTEMAS'` en workspace, lista de borradores y snapshot | `shared/programacion-academica-api.mjs:33, 113, 133` y `.d.mts:87, 94, 111` | Ámbito validado contra el perfil (B2, B4) |
| 2 | Fuente de demanda fijada a `SISTEMAS`, `PLAN-2018`, `2026-2` y `2027-I`; estimador por estudiantes limitado a `SISTEMAS` / `SYN-SIS-PLAN` | `programacion-academica-api.mjs:249-262`, `.d.mts:81`, `backend/src/programacion-academica/demand-estimator.ts:147` | Fuente con `schoolId` y `planId` del perfil (B7) |
| 3 | Workspace del cliente construido con `schoolId: 'SISTEMAS'` y `period === '2027-I'` | `client/src/data/planningSession.ts:598-600` | Ámbito tomado de la sesión (B4) |
| 4 | Alcance del perfil de rondas `FISI/SISTEMAS/2027-I` | `shared/programacion-academica-rounds.mjs:40, 69` | Perfil por ámbito (B2). `shared/enrollment-rule-profiles.mjs` es del lado prematrícula (frontera PA-SQL-1): **no se modifica**, solo se copia su patrón |
| 5 | Lista de cursos de tesis duplicada | `shared/academic-planning-policy.mjs:3` y `planning-engine/solver.py:25` | Atributo de catálogo; `resolveCourseTargetCapacity` ya acepta `catalogTargetCapacity` (B3) |
| 6 | Umbral de ciclo superior `cycle >= 7` | `solver.py:72, 435, 579, 691`; regla de tarde en `planning-engine.client.ts:317`; copiloto y auditoría en `planning-engine/advisor.py:287-291`, `assistant/tools/schedule.py:121` y `assistant/tools/normative.py:309, 357` | Parámetro de perfil por escuela y plan (B5), leído por igual en el solver y en el copiloto |
| 7 | **Clave de cohorte `(ciclo, ordinal)`** | `solver.py:343, 524, 580, 692, 772, 784, 796, 852`; `schedule-generator.ts:328, 375, 418, 476-477, 558`; `schedule-validator.ts:373` | `(schoolId, planId, ciclo, ordinal)` (**B1, corrección**) |
| 8 | Elegibilidad docente `facultyId === 'FISI' && synthetic` | `solver.py:58`, `schedule-generator.ts:845`, `schedule-validator.ts:293`, `demo-proposal.service.ts:358`, `planning-engine.client.ts:44` | Elegibilidad por adscripción (departamento y cursos habilitados) (B6) |
| 9 | Revisión de política `FISI-PLANNING-1`, periodo `YYYY-I/II` | `academic-planning-policy.mjs:132`, `planning-engine/models.py:141`; textos de auditoría en `assistant/tools/normative.py:36, 330, 345, 357, 386, 397` | `FISI-PLANNING-2` con ámbito (B4); los textos citan la revisión y la escuela del perfil activo |
| 10 | Ciclo limitado a 1–10 y demanda por defecto por paridad | `academic-planning-policy.mjs:137-142` | Rango de ciclos por plan (B3) |
| 11 | Límite `PLANNING_LIMITS.courses = 96` | `academic-planning-policy.mjs:2` | Subirlo solo tras la prueba de rendimiento (B9) |
| 12 | Consulta normativa con `facultyId: 'FISI'` fijo | `planning-engine.client.ts:523` | Tomarlo del ámbito (B4) |
| 13 | Agregado 2026-2 solo de Sistemas, plan 2018 | `shared/academic-demand-aggregate-2026-2.mjs:2, 10` | Un agregado por escuela y plan; plan 2023 como brecha (B7) |

### B1 · Clave de cohorte con escuela y plan (Fase 0, corrección)

**Problema.** La restricción de no solapamiento de cohorte se agrupa hoy solo por `(cycle, ordinal)`. Si en una misma propuesta conviven dos escuelas o dos planes, se impone una restricción falsa:
- la sección 1 de ciclo 3 de Sistemas no podría coincidir con la sección 1 de ciclo 3 de Software;
- lo mismo ocurre con el plan 2018 frente al plan 2023 en el mismo ciclo.

Esto reduce la cobertura sin razón y produce diagnósticos engañosos.

**Cambio.**
1. Agrega `schoolId` y `planId` opcionales a la sección en el modelo (`planning-engine/models.py:124, 152`) y en el contrato TS.
2. Los identificadores se declaran juntos. Para esas secciones la clave es `(schoolId, planId, cycle, ordinal)` en el solver Python, el generador TS y el validador TS. Las secciones sin ámbito explícito mantienen su agrupación por ciclo y ordinal.

**Pruebas.**
- Dos secciones de igual ciclo y ordinal pero de escuelas distintas pueden solaparse.
- Si son de la misma escuela y el mismo plan, no pueden.
- Si son de distinto plan en la misma escuela, pueden.
- Sin campos, el comportamiento es idéntico al actual (regresión con el escenario de 121 secciones: 105/121 por defecto).
- Propiedad Hypothesis y fast-check: el solver, el generador TS y el validador TS coinciden en qué pares son conflicto.

**Terminado.** El generador y el validador TS comparten la función de clave. El solver usa el equivalente en Python y las pruebas comprueban el mismo criterio en los tres caminos.

### B2 · Perfil de planificación por ámbito (Fase 1)

**Cambio.** Crea `shared/academic-planning-profile.mjs`, reutilizando el patrón de `enrollment-rule-profiles.mjs` y del perfil de rondas: `scope`, `sources[]` con `origin`, `class` y `status`, y `gaps[]`. Contenido:
- `scope: { facultyId, academicPeriod, schools: [{ schoolId, planIds[] }] }`;
- parámetros: umbral de ciclo superior, ventanas por escuela y plan, `maxConsecutiveMinutes` (A5), peso de troncales (A6), capacidades por defecto y por tesis;
- cada parámetro sin fuente institucional lleva `status: 'local-only'`;
- cada parámetro desconocido genera una brecha que bloquea la generación para ese ámbito, con un mensaje en español.

**Pruebas.**
- El perfil de Sistemas-2018 reproduce exactamente el comportamiento actual.
- Una escuela sin perfil produce la brecha `PROFILE_MISSING`, no un valor por defecto.
- Un plan desconocido produce la brecha `PLAN_OR_OFFER_UNKNOWN`.

### B3 · Catálogo con escuela, plan y atributos de curso (Fase 1)

**Cambio.** Cada curso del catálogo lleva:
- `schoolId`, `planId`, `cycle`, `credits`;
- `courseKind: 'regular' | 'thesis' | 'elective'`;
- `targetCapacity` opcional;
- `priority` (A6).

Con esto se eliminan `THESIS_COURSE_IDS` en shared y en el solver: la capacidad sale de `courseKind` y `targetCapacity`. El rango de ciclos lo da el plan. Un mismo código de asignatura en dos planes se trata como dos cursos distintos, salvo que exista una equivalencia aprobada (B8).

**Pruebas.**
- El catálogo actual migrado reproduce las 121 secciones.
- Un curso con un `planId` fuera del perfil se rechaza.
- Dos planes con códigos solapados no se mezclan.

### B4 · Contratos con ámbito validado (Fase 1)

**Cambio.**
- Sustituye los literales `'SISTEMAS'`, `'PLAN-2018'` y `'2027-I'` (inventario #1–#4, #9, #12) por validación contra el perfil activo.
- Sube la revisión a `FISI-PLANNING-2`. Mantén la lectura de borradores en `FISI-PLANNING-1` como Sistemas-2018 implícito, de solo lectura y migrable.
- El export PA-SQL-1 incluye `schoolId` y `planId` por sección (contrato PA-SQL-1, ver [GLOSSARY.md](../GLOSSARY.md)).

**Pruebas.**
- Workspace multiescuela válido.
- Escuela fuera del perfil, rechazada.
- Borrador antiguo, legible.
- Snapshot publicado con escuela y plan por sección.

### B5 · Política horaria por escuela y plan (Fase 1)

**Cambio.** `planning_time_rank` y su equivalente TS leen el umbral de ciclo superior y las ventanas desde el perfil, por escuela y plan, en lugar de `cycle >= 7`. El copiloto y la auditoría Etapa 4 (inventario #6) leen el mismo parámetro. Si no, el solver aplicaría un umbral y el copiloto explicaría otro, lo que sería un problema de veracidad (R05). Las ventanas reales son institucionales; en el prototipo se marcan `local-only`.

**Pruebas.**
- Dos escuelas con umbrales distintos en la misma propuesta.
- Regresión de Sistemas con umbral 7.
- La auditoría Etapa 4 y la herramienta `schedule` del copiloto reportan el umbral del perfil, no 7 fijo.

### B6 · Elegibilidad docente por adscripción (Fase 1)

**Cambio.** Sustituye las 5 comprobaciones `facultyId === 'FISI' && synthetic` (inventario #8) por una sola función compartida, `isTeacherEligible(teacher, course, profile)`. La función considera:
- la habilitación en el curso (`courseIds`);
- el departamento (DACC o DAISW) según la adscripción de la asignatura;
- la fuente de la habilitación.

El tope del Art. 7 se sigue aplicando por docente sobre el total de escuelas.

**Pruebas.**
- Un docente que dicta en dos escuelas suma su carga.
- Un docente de otro departamento sin habilitación no es elegible.
- Las cinco implementaciones dan el mismo resultado.

### B7 · Demanda por escuela y plan; plan 2023 como brecha (Fase 1)

**Cambio.**
- Las fuentes de demanda se indexan por `(schoolId, planId)`.
- Para el plan 2023, y para cualquier escuela sin agregado observado, la estimación es `no-observed-offer` y aparece una brecha visible. No se rellenan valores en silencio.
- Para las pruebas se usa un plan sintético `SYN-PLAN-B` con códigos ficticios. **No se inventan códigos del plan 2023.**
- Construir un agregado real del plan 2023 o de otra escuela es un paso aparte. Requiere la autorización del operador y que el operador entregue datos anonimizados; ningún agente lo hace por su cuenta.

**Pruebas.**
- Sistemas-2018 sigue usando el agregado observado.
- Un plan sintético sin historial muestra la brecha y no preselecciona cursos.
- Una mezcla de fuentes en una misma propuesta conserva la procedencia por curso.

### B8 · Equivalencias y secciones compartidas entre planes (Fase 2, especificación)

Durante la transición entre planes, un curso del plan 2018 y su equivalente del plan 2023 podrían dictarse en una misma sección, compartiendo docente, aula y horario. Esto **no se implementa sin una tabla de equivalencias aprobada** (pregunta abierta Q-29 en `docs/domain/fisi/2026-II/open-questions.md:45`).

Entregable: una especificación del modelo de "sección espejo" (una sección física, varias asignaturas lógicas, capacidad compartida) y la brecha `PREREQUISITE_OR_EQUIVALENCE_UNKNOWN` mientras no exista la tabla.

### B9 · Escala y rendimiento (Fase 1)

Toda la facultad (tres escuelas, uno o dos planes) superará el límite de 96 cursos. Antes de subir `PLANNING_LIMITS`:
- genera un escenario sintético de unos 3 × 56 cursos y más de 350 secciones;
- mide el tiempo de CP-SAT, la memoria y la cobertura en la máquina de referencia;
- fija nuevos límites con margen.

Si el tiempo de resolución es excesivo, documenta la alternativa por escuela con reservas (B.0) como decisión del Comité.

### B10 · Interfaz multiescuela (Fase 2)

**Cambio.**
- Agrega un selector de ámbito (facultad y periodo) y filtros por escuela y plan en Preparación, Horario y Revisión.
- Los contadores, la cobertura y el resumen explicativo (A1) se desglosan por escuela y plan.
- Sigue la dirección de diseño; es producto interno y no replica el SUM.

**Pruebas.**
- Un filtro por escuela muestra solo sus secciones, pero los conflictos se calculan en conjunto.
- Una escuela con brecha de perfil se ve bloqueada con su mensaje.

---

## Secuencia

```
Fase 0 (equipo, antes del 10-12):  A2, A1, R0 → B1
Fase 1 (Compuerta 4):              B2 → B3 → B4 → {B5, B6, B7} → B9
                                   A3, A4, A5 (usa B2), A6 (usa B3), A7
Fase 2 (Compuertas 3 y 5):         B8 (requiere tabla de equivalencias) → B10
                                   R09, R16, R27, R04, R17, R18, R28, R23: carga de datos institucionales
                                   R22, R15, R20, R24, R08: dictamen, capacitación, benchmark, corpus
```

## Plan de pruebas

- Cada ticket cubre los casos de éxito, vacío, error y frontera indicados.
- Las suites afectadas pasan: datos del cliente, `shared`, specs backend afectadas, pytest del motor y repo guardrails.
- Escenario de regresión fijo (test R0): 121 secciones observadas con resultado 105/121 por defecto, 120/121 con tarde y sábado, y 121/121 con nombrados a 12 h. B1, B2, B3 y B4 no deben alterarlo.
- Las propiedades de equivalencia entre solver, generador y validador (B1, B6) corren en CI.
- Se reporta por separado: build y lint, pruebas unitarias, integración React → NestJS y Playwright. Lo que no se ejecutó se reporta como no ejecutado.

## Criterios de terminado

- Fase 0:
  - R0, A1, A2 y B1 hechos, con tests que pasan;
  - filas R25 y R06 de la tabla 3.3 y condición de la Compuerta 1 actualizadas con la redacción `local-only`.
- Parte B:
  - el grep de los literales `'SISTEMAS'`, `'PLAN-2018'` y `THESIS_COURSE_IDS` en `shared/programacion-academica-*.mjs`, `shared/academic-*.mjs`, `backend/src/programacion-academica/`, `client/src/data/academicScheduling.ts`, `client/src/data/planningSession.ts` y `planning-engine/` devuelve solo el perfil de Sistemas-2018 y sus tests;
  - los contratos del lado matrícula y prematrícula (`prematricula-*`, `enrollment-*`, `local-profile-dashboard`, `matricula-regular`) quedan fuera de esta comprobación y no se modifican;
  - un escenario sintético con dos escuelas y dos planes genera una propuesta sin conflictos falsos de cohorte y con conflictos reales de docente y aula.

## Condiciones de parada (STOP)

- Un ticket necesita leer `datos-reales/` o datos del operador: detente y pide una reproducción sintética.
- Un ticket requiere un valor institucional desconocido (plan 2023, equivalencias, ventanas, troncales, umbral de horas consecutivas): modélalo como brecha y no inventes el valor.
- El escenario de regresión de 121 secciones cambia de resultado sin que el ticket lo justifique: detente y reporta.
- B9 muestra tiempos de resolución inaceptables: no subas los límites; escala la decisión B.0.
- Un cambio que altere la estructura, los estilos, los textos fijos o la navegación de pantallas de estudiante replicadas del SUM queda fuera de alcance. Cambiar solo datos sintéticos mostrados, como los seudónimos de A4, está permitido.
- Un cambio que requiera modificar los contratos del lado matrícula o prematrícula (frontera PA-SQL-1): detente y consulta.

## Efecto en el informe de gobernanza

| Ticket | Filas | Redacción permitida |
|---|---|---|
| A1 | R25, Compuerta 4 | "Resumen por sección implementado localmente; verificación en Compuerta 4" |
| A2 | R06, Compuerta 1 | "disabled por defecto (local); falta filtro PII en texto libre" |
| B1 | Nueva nota en la sección 2 (arquitectura) | "Clave de cohorte por escuela y plan; preparación multiescuela local" |

El conteo de bandas de la tabla 3.3 no cambia en la Fase 0: R06 baja de puntaje (8 a 5) pero sigue en Medio, y ningún residual cambia de banda sin la verificación de su compuerta.

## Preguntas abiertas para la facultad

1. Planes vigentes por escuela (Sistemas, Software, Computación) y tabla de equivalencias entre el plan 2018 y el plan 2023 (Q-29).
2. Cursos de tesis y troncales por plan.
3. Umbral de ciclo superior y ventanas horarias por escuela.
4. Límite de horas consecutivas por docente.
5. Si la Dirección acepta una resolución única para toda la facultad, o prefiere resolver por escuela con reservas.
