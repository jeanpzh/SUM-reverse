# Evaluación: asistente contextual de planificación con GenUI

Fecha: 2026-11-12. Estado: propuesta de evolución, no implementación ni ADR aprobado.

## Conclusión

La evolución es viable y útil para explicar faltantes, relacionar restricciones y comparar alternativas. Recomiendo un único asistente con herramientas acotadas, componentes React conocidos y confirmación explícita. No recomiendo agentes especialistas múltiples, un segundo motor de reglas ni generación libre de interfaces.

El objetivo medible es ayudar a decidir qué cambiar y comprobar el resultado. Un LLM no resuelve por sí mismo un déficit de unas 40 secciones: debe distinguir falta de recursos, restricciones temporales, autorizaciones pendientes y búsqueda inconclusa. Tampoco debe sumar impactos de decisiones que pueden afectar las mismas secciones.

## Alcance y procedencia

Se inspeccionó código local en modo lectura, sin servidores, proveedores LLM, navegador ni datos privados. Las conclusiones UX son inferencias del flujo y los componentes; no son hallazgos de una nueva prueba de usabilidad visual.

Hay dos versiones distintas:

- Checkout raíz `/home/ubuntu/projects/SUM-reverse`, commit `c8ac97d`, rama `fix/planning-assistant-access`.
- Referencia principal de la continuación histórica: `/home/ubuntu/.t3/worktrees/SUM-reverse/t3-81820e33`, commit `c700f22`, rama `feat/publication-sql-boundary`, limpia al inspeccionarla. En adelante, las rutas de evidencia se refieren a este worktree, salvo indicación contraria.

La raíz aún conecta el consejero con `/v1/advisor` de Python. En la versión reciente esa conexión fue sustituida por decisiones retenidas. No trasladar una implementación desde un checkout al otro sin reconciliar esa diferencia. CodeGraph se consultó primero en ambos; en el worktree advirtió desactualización del índice en decisiones, por lo que se comprobaron los archivos actuales.

Fuentes: código local, contratos y ADR-0001/0002; sus descripciones históricas no se tomaron como prueba de conectividad actual. No se accedió a `datos-reales/`, sesiones SUM, archivos de entorno, credenciales ni servidores del operador.

## Auditoría del recorrido actual

1. Preparación configura cursos, demanda y recursos; el estado operativo vive en `client/src/data/planningSession.ts`.
2. Generación produce una propuesta, cobertura, certificado de capacidad, decisiones, prelación y reporte normativo. NestJS retiene la propuesta y controla su versión.
3. `PlanningScheduleStage.tsx:20` separa Horario y Por resolver. Este último muestra `PlanningDecisions`, agrupado por causa y con detalles bajo demanda; ya existe divulgación progresiva.
4. `PlanningAdvisor.tsx:18` ofrece «Aplicar varias a la vez», abre un diálogo y llama a `fetchAcademicProposalAdvice` (`academicScheduling.ts:214`).
5. `demo-proposal.service.ts:287` valida la versión y el perfil normativo. `planning-engine.client.ts:91` transforma decisiones retenidas en recomendaciones y devuelve `source.mode = engine-decisions` (`:148`). No hay llamada al LLM ni nueva simulación en esa ruta reciente. La selección enviada se valida, pero no calcula un impacto combinado.
6. Aplicar recomendaciones pasa por comandos del estado del cliente y regeneración; guardar, aprobar y publicar siguen siendo decisiones separadas. Deben conservarse las protecciones de versión, bloqueo y ajustes manuales.
7. En paralelo, el panel lateral `PlanningContextPanel` contiene `PlanningNormativeChat`. `useNormativeChat.ts:38` envía solo la pregunta anterior respondida, periodo, fecha y régimen a `normative.client.ts:6`. No envía propuesta, sección seleccionada, decisiones ni recursos actuales. Elegir docente sintético solo determina el régimen (`useNormativeChat.ts:96`).
8. `normative.py` filtra y recupera documentos; `rag_chain.py` combina BM25 y búsqueda semántica, valida citas y ofrece respuesta extractiva si falla la generación. La consulta documental no concede autorizaciones.

## Capacidades existentes y límites

### RAG y herramientas

LangChain ya está declarado en `planning-engine/pyproject.toml`; no hay que introducirlo desde cero. La recuperación híbrida, corpus con metadatos, controles de procedencia y adaptadores de modelos son reutilizables.

`planning-engine/advisor_agent.py:67` contiene un agente acotado: `inspect_bottlenecks` y `simulate_patches_cpsat`, dos rondas, cuatro llamadas solicitadas por el modelo y fallback determinista. Trabaja con un catálogo cerrado y copias de entradas. Es una capacidad existente, pero no equivale al asistente operativo actual ni está conectada al endpoint reciente del consejero.

El RAG del agente heredado se precarga mediante una consulta fija sobre carga (`advisor.py:437`); el agente no decide consultar normas según la pregunta ni dispone de herramientas para consultar carga, disponibilidad y contexto operativo por separado.

**Riesgo de reutilización:** `run_cpsat_dry_run` aplica convenciones heredadas, incluyendo carga y disponibilidad sintéticas para recursos de referencia. La versión reciente valida perfiles, autorizaciones y certificados más ricos. Reutilizar protocolo de herramientas y pruebas, pero no reactivar ese simulador como autoridad sin demostrar equivalencia con la preparación vigente del motor.

### GenUI

Ya existen componentes de dominio: `SuggestionCard`, `AdvisorFindings`, `AdvisorImpact`, `AdvisorOutcome`, `NormativeAdvice`, `NormativeEvidence`, tablas y vistas de semana. Son una base para GenUI controlada. Hoy se componen en lugares fijos; no existe un contrato conversacional que seleccione componentes y acciones según herramientas ejecutadas.

### Contexto y confirmación

Existe estado operativo y versionado; falta su vínculo explícito con cada turno conversacional. El historial en `useNormativeChat` vive en React y se borra al cambiar periodo o filtros. No hay memoria durable de entidades seleccionadas, alternativas evaluadas o propuestas de acción.

Ya hay confirmación mediante acciones explícitas de interfaz y regeneración. Falta un protocolo de propuesta conversacional persistible, cancelable, vinculado a versiones y protegido ante reintentos. Un `interrupt` del grafo no sustituye la autorización del dominio ni el control de concurrencia.

## Hallazgos priorizados

Todos tienen confianza alta respecto del código; su impacto sobre personas requiere validación de tareas. S/M/L indica esfuerzo relativo, no estimación de calendario.

| Prioridad | Hallazgo y evidencia | Impacto | Esfuerzo / riesgo del cambio |
| --- | --- | --- | --- |
| P1 | Chat sin propuesta ni decisiones: `useNormativeChat.ts:51` | No puede responder con fundamento «¿por qué faltan estas secciones?» | M / medio |
| P1 | Consejero reciente y agente Python desconectados: `demo-proposal.service.ts:306`, `planning-engine.client.ts:148` | Añadir un chat al agente heredado puede crear dos diagnósticos incompatibles | M / alto si se reactiva sin adaptar |
| P1 | Condición necesaria y simulación son conceptos distintos: `PlanningAdvisor.tsx:31`, `planning-engine.client.ts:142` | La comparación debe identificar qué fue medido y qué solo se dedujo | M / medio |
| P1 | No existe confirmación conversacional con identidad de operación y contexto vigente | Una respuesta antigua o un reintento podría proponer cambios sobre otro estado | L / alto |
| P2 | Ayuda normativa, cola y diálogo requieren cambiar de superficie: `PlanningScheduleStage.tsx:42`, `PlanningContextPanel.tsx` | El usuario reconstruye la relación entre causa, norma y acción | M / medio |
| P2 | Memoria limitada a una pregunta: `useNormativeChat.ts:38` | «La segunda opción, pero sin sábado» pierde las entidades y opciones previas | M / medio |
| P2 | Pruebas de agente y normativa existen, pero no prueban el futuro recorrido combinado | Pasar tests del agente aislado no acredita herramientas reales ni confirmación integrada | M / bajo |

No se reporta como defecto la separación entre motor determinista y LLM: es una decisión correcta de ADR-0001. Tampoco se propone retirar las interfaces directas ni obligar a conversar para tareas simples.

## Arquitectura propuesta

**React → API de planificación NestJS → orquestador Python acotado → herramientas de lectura/RAG/simulación → respuesta estructurada → revisión humana → comandos de dominio existentes.**

- **React** conserva panel lateral redimensionable y modo ancho. Renderiza exclusivamente componentes registrados. Los botones generan intenciones tipadas; no ejecutan código ni endpoints suministrados por texto del modelo.
- **NestJS** resuelve contexto vigente, acceso, versiones y ejecución de cambios. Mantiene la autoridad sobre borradores, revisión, aprobación y publicación. Inicialmente las mutaciones siguen por las acciones actuales; no se entregan al modelo herramientas de escritura.
- **Python** reúne el agente y recuperación existentes detrás de una frontera explícita, sin incorporar otro servicio. Decide qué lecturas necesita, explica resultados y prepara propuestas. Los cálculos y simulaciones permanecen en funciones deterministas.
- **Motor** conserva preparación canónica, perfiles y validadores. Un escenario utiliza la misma ruta de construcción de entradas que una generación real, sobre una copia y sin persistencia. Exige un contrato nuevo de escenarios antes de ofrecer comparaciones que hoy no existen.
- **Persistencia conversacional** guarda referencias, mensajes acotados, decisiones del usuario y recibos de operación. No duplica el workspace como fuente de verdad. Sin memoria global entre planes en la primera versión.

Una revisión previa debe decidir la API de lectura del contexto: el estado todavía no guardado vive en React y no siempre coincide con el borrador persistido. Ante cambios locales, el asistente puede mostrar la propuesta anterior como histórica, pero debe invalidar acciones y pedir sincronizar o regenerar antes de simular. No asumir que `draft.version` identifica todo cambio local.

### Herramientas mínimas propuestas

1. `get_planning_context`: propuesta, revisión, cobertura y decisiones retenidas.
2. `get_teacher_load`: carga asignada, externa declarada, máximos configurados/autorizados y datos faltantes, con unidades explícitas.
3. `get_availability`: ventanas y recursos configurados; ausencia de información no equivale a disponibilidad libre.
4. `retrieve_normative_evidence`: recuperador actual con facultad, periodo, régimen, fecha y revisión de corpus; devolver citas y límites de aplicabilidad.
5. `evaluate_scenario`: decisiones permitidas, restricciones del usuario y simulación canónica sin escribir. Se incorpora después de resolver equivalencia con el motor vigente.

Datos académicos estructurados se consultan por servicios, sin convertirlos en documentos vectoriales. Herramientas resuelven IDs dentro del contexto autorizado; no aceptan SQL, URLs libres, rutas de archivos ni selección arbitraria de otro plan. El RAG decide qué evidencia aporta, pero no define permisos ni reemplaza los perfiles normativos ejecutables.

### Estado y contrato propuesto

Definir una extensión compatible en `shared/programacion-academica-api.*` después de revisar validadores existentes; no reemplazar `AcademicAdvisorResponse` ni duplicar DTOs compatibles.

Cada turno y acción referencian: `conversationId`, `turnId`, `draftId?`, `draftVersion?`, `proposalId`, `editVersion`, revisión del perfil, revisión del corpus y huella de configuración efectiva. Separar estado del grafo, estado del dominio y estado de presentación.

Respuesta propuesta: texto breve más bloques discriminados de resumen, evidencia, tabla de carga, comparación de escenarios, horario de escenario y propuesta de acción. Reutilizar tipos de dominio; validar discriminante y propiedades en Python, frontera NestJS y adaptador React. El servidor adjunta evidencia y resultados, no acepta cifras redactadas por el modelo como métricas.

La GenUI es una composición permitida de componentes existentes. No genera JSX, HTML arbitrario, CSS ni JavaScript. El calendario utiliza el renderizado de planificación actual, con estado de escenario visible; no modifica `WeeklySchedule` compartido con alumnos.

### Ciclo de una acción

Preparada → revisada → confirmada → validada de nuevo → ejecutada → resultado registrado; alternativas terminales: rechazada, cancelada, caducada o fallida.

La propuesta incluye cambios exactos, advertencias sobre ajustes manuales, versión base y resultado previsto o estado «sin simulación». Confirmar manda un ID de propuesta del servidor, huella e identidad de operación; no un patch libre redactado por el chat. Revalidar permisos, perfil, versión, disponibilidad y estado de bloqueo antes del efecto. Un conflicto devuelve contexto actualizado y exige nueva revisión.

El recibo de idempotencia vincula identidad de operación y payload: repetir devuelve el resultado, reutilizar la identidad con otro contenido se rechaza. Cancelar no modifica configuración. Guardar sigue explícito. Aprobar/publicar y registrar autorizaciones formales permanecen fuera de las herramientas iniciales.

Si cambia la propuesta, las tarjetas anteriores quedan como históricas y sin botones de aplicación. Si una operación falla, mostrar el estado real y las opciones de recuperación; no informar éxito porque el modelo lo afirme. La cancelación visual no acredita cancelación del trabajo del servidor: debe existir un protocolo específico para ello.

## Experiencia propuesta para el caso de unas 40 secciones

1. Abrir ayuda desde Por resolver o desde una sección y preguntar «¿Qué está impidiendo completar el horario?». El contexto visible identifica plan, periodo y versión.
2. Mostrar una respuesta breve con los pendientes reales y sus causas respaldadas. Separar causas que comparten secciones; no presentar una suma como total independiente.
3. Ofrecer pocas acciones pertinentes: «Ver cursos afectados», «Comparar alternativas» y «Ver sustento». La cola completa sigue disponible.
4. Ante «No quiero usar sábado», conservar esa preferencia como restricción del escenario, sin cambiar aún la configuración. Preguntar solo cuando falte una decisión imprescindible.
5. Comparar alternativas con secciones completas, parciales y pendientes; cambio requerido; necesidad de autorización; calidad de la búsqueda. Capacidad teórica, condición necesaria y cobertura obtenida llevan etiquetas diferentes.
6. Revisar una alternativa, confirmar sus cambios y regenerar mediante el flujo existente. Mostrar después resultado real y pendientes restantes; nunca prometer que se completarán las 40 secciones antes de evaluarlo.

Detalles normativos, cursos y trazas de herramientas van bajo demanda. No mostrar razonamiento interno del modelo. No renderizar cuarenta tarjetas si basta agrupar por causa. Mantener acceso por teclado, foco tras acciones, lectores de pantalla, layout estrecho y zoom al 200%.

## LangChain/LangGraph: decisión y trade-offs

Mantener LangChain para modelos, herramientas y recuperación. La primera fase puede extender el bucle acotado existente sin migrar framework.

Adoptar un solo grafo LangGraph cuando se implemente continuidad durable o pausas/reanudaciones: contexto → elegir lectura → herramientas → validar evidencia → responder/proponer. El grafo añade control explícito y recuperación, pero también esquema de checkpoints, migraciones, limpieza y reanudaciones que requieren pruebas. No aporta por sí solo mejores decisiones académicas.

La documentación oficial distingue checkpoints por conversación y memoria entre conversaciones; para este producto basta el primer alcance inicialmente: [Persistence](https://docs.langchain.com/oss/python/langgraph/persistence). Los [interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts) permiten revisión humana, pero al reanudar pueden repetirse nodos: separar aprobación y efecto, y conservar idempotencia de dominio.

Agentic RAG permite decidir cuándo recuperar evidencia. La alternativa de recuperación fija es más predecible y barata para preguntas normativas simples; mantener ambas rutas según intención, con límites de consultas y aclaración ante evidencia insuficiente. No añadir bucles de autoevaluación ilimitada. Véase [Retrieval](https://docs.langchain.com/oss/python/deepagents/retrieval).

La conversación añade latencia y coste variable; no ejecutar el solver por cada turno. Reutilizar análisis retenido, consultar normativa solo cuando sea relevante y simular a petición. Cualquier caché debe incluir huellas de recursos, perfil, configuración y corpus, no solo el texto de la pregunta. Antes de elegir un SDK GenUI adicional, probar la composición React existente: un nuevo protocolo o framework no es requisito para tarjetas tipadas.

## Integración incremental y criterios de avance

Orden recomendado; todos los cambios son futuros, no tareas ejecutadas por esta auditoría.

**Fase 0 — Fijar base y contrato.** Usar la versión reciente, documentar la diferencia con raíz y caracterizar `engine-decisions`. Contrato de contexto vigente y estados de respuesta. Criterio: una misma propuesta devuelve los mismos hechos con y sin LLM; pruebas rechazan propuesta ajena, revisión incorrecta, perfil cambiado y configuración local desactualizada. No reactivar el consejero heredado.

**Fase 1 — Asistente de lectura con GenUI.** Unificar entrada de ayuda en el panel existente; reutilizar cola, citas y componentes. Herramientas de contexto, carga, disponibilidad y RAG; memoria acotada de entidades y preferencias. Criterio: preguntas de faltantes y seguimiento responden con datos del plan y referencias verificables; cero escrituras, incluso ante instrucciones maliciosas en chat o corpus. Evaluar navegación y comprensión con usuarios no técnicos.

**Fase 2 — Alternativas verificadas.** Contrato de escenarios y simulación canónica, sin mutación. Criterio: una alternativa preserva límites normativos, disponibilidad, coherencia de hora lectiva y separación por periodo; `search-limit` nunca se convierte en imposible; cifras de comparación provienen del resultado del motor. Selecciones vacías, incompatibles y efectos solapados se manejan explícitamente.

**Fase 3 — Continuidad durable y HITL.** Incorporar LangGraph/checkpointer si se requiere reanudar entre sesiones; añadir identidad de operaciones y confirmación vinculada a contexto. Criterio: rechazo/cancelación produce cero cambios; doble confirmación o reconexión no duplica operaciones; cambiar recursos entre propuesta y confirmación invalida la acción; fallo tras commit recupera el recibo. La aprobación/publicación sigue separada.

**Fase 4 — Evaluación y simplificación.** Medir si el asistente reduce tiempo y errores frente a la cola actual. Si no mejora tareas, conservar las herramientas y reducir conversación. No introducir múltiples agentes sin una necesidad medida de aislamiento o especialización.

## Validación planificada

No se ejecutaron estas pruebas en la auditoría. Antes de correrlas, revisar scripts y asegurar procesos propios, entradas construidas sintéticamente y ausencia de snapshots privados; no usar servidores del operador. Los scripts de proveedor real no forman parte de la validación inicial.

- Cliente: `pnpm --dir client build`, `pnpm --dir client lint`, `pnpm --dir client test:data`. Patrones: `academicAdvisor.test.ts`, `planningDecisions.test.ts`, `academicNormative.test.ts`.
- Backend: `pnpm --dir backend build`, `pnpm --dir backend lint`, `pnpm --dir backend test` y escenarios e2e nuevos del contrato cuando se implementen. Los tests unitarios aislados no acreditan la integración.
- Motor: pruebas con entorno extractivo y modelos inyectados, siguiendo `test_advisor_agent.py`, `test_answer_quality.py`, `test_window_decisions.py` y `test_capacity_prelation.py`. Ejecutar la selección offline explícita antes de ampliar a una suite que pueda necesitar infraestructura.
- UI local React → NestJS → Python: adaptar el harness `client/scripts/verify-planning-redesign-stack.mjs`, que posee procesos y directorio temporal de borradores, tras revisar la configuración íntegra. Ejecutar `pnpm --dir client verify:planning-chat` y `verify:planning-assistant`, más los casos nuevos de escenario/confirmación.

Matriz mínima criterio → escenario → resultado esperado: plan incompleto → preguntar causa → datos iguales al motor; seguimiento → descartar sábado → preferencia conservada sin escritura; RAG insuficiente → pedir autorización → abstención y datos faltantes; propuesta obsoleta → confirmar → rechazo sin efecto; doble envío → confirmar dos veces → un único resultado; error de herramienta → responder → error explícito sin métricas inventadas; comparar dos alternativas superpuestas → total → no sumar secciones duplicadas; cambiar periodo → continuar → contexto aislado.

Evaluación UX propuesta: comparar cola actual y asistente con tareas equivalentes y participantes no técnicos; registrar tiempo hasta identificar la siguiente acción, errores al interpretar cobertura/autorización y ayudas necesarias. Fijar umbrales tras medir la línea base; no inventar porcentajes de mejora. Registrar p50/p95 de latencia, llamadas y coste por tarea resuelta sin incluir nombres, prompts privados ni cuerpos de herramientas sensibles en telemetría.

## Límites y preservación

Esta propuesta solo autoriza como alcance futuro el panel de asistencia, la composición de recomendaciones/decisiones y las vistas nuevas de revisión de escenarios dentro de `/local/programacion-academica`. Toda implementación requiere preservar `docs/design-direction.md`, las interfaces existentes, calendario, guardado explícito, revisión, aprobación y publicación. Pantallas SUM del alumno, selector de módulos, tokens `--sum-*` y componentes compartidos quedan fuera.

No se auditó de forma exhaustiva el solver, la infraestructura SQL, autenticación, proveedores desplegados, costes reales ni seguridad de todo el repositorio. No se reprodujo el caso de 40 secciones, ni se certificó fidelidad visual o integración en ejecución. La utilidad propuesta se debe demostrar con ese escenario construido sintéticamente.

La auditoría modificó únicamente este documento. La elección de fases no constituye autorización para implementar nuevos contratos, instalar dependencias o cambiar el dominio.
