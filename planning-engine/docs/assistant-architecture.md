# Arquitectura del asistente de planificación (`PA-ASSISTANT-2`)

**Estado:** implementado en `planning-engine/assistant/` detrás de `POST /v1/assistant/turn`.
**Ámbito:** producto interno de programación académica (`/local/programacion-academica`). No aplica a pantallas SUM del alumno.

## 1. Principios e invariantes

- **Verdad determinista:** los números, parches CP-SAT, opciones y auditorías provienen exclusivamente de herramientas tipadas de solo lectura/simulación; el asistente nunca muta estado (el usuario aplica opciones vía NestJS con control de versión `editVersion`).
- **Citas cerradas:** solo `assistant/tools/normative.py` produce citas desde el corpus local revisado (`RR 001380-2026-R`).
- **Privacidad en frontera:** todo nombre o ID docente se seudonimiza (`DOCENTE_NNN`) en `privacy.py` antes de cualquier llamada al modelo y se rehidrata solo al ensamblar la salida en `assemble.py`.
- **Sin enrutamiento por palabras clave:** las acciones de botones/chips viajan como acciones tipadas (`FollowUpAction`); el texto libre siempre pasa por el enrutador LLM. Con proveedor apagado, las acciones tipadas siguen funcionando y el texto libre responde honestamente que requiere proveedor.
- **Presupuesto acotado:** límite de pared (`SUM_ASSISTANT_DEADLINE_MS`), límite de llamadas de modelo/herramienta (`Budget`) y tope de simulaciones CP-SAT por turno.

## 2. Grafo LangGraph (`graph.py`)

Nodos del grafo compilado (`_TURN_GRAPH`):

1. `route_or_run` — ejecuta acciones estructuradas (`FollowUpAction` vía `followups.py`, o `diagnose`/`simulate` vía `deterministic.py`), o invoca `route()` en `router.py` (con modelos por rol `SUM_LLM_MODEL_ROUTER`, `SUM_LLM_MODEL_AGENT`, `SUM_LLM_MODEL_WRITER`).
2. `dispatch` — planifica oleadas de hasta 2 especialistas con dependencias satisfechas (`Send`).
3. `specialist` — ejecuta agentes acotados (`agents/diagnosis.py`, `agents/entity.py`, `agents/scenario.py`, `agents/normative.py`) con listas blancas de herramientas en `registry.py`.
4. `guard` — aplica `guard.py` (restricciones `avoid_*`, respaldo de escenarios, marca `requiresAuthorization` y consulta normativa cuando corresponde, atribuido al agente `guard`).
5. `writer` — selecciona un único dueño del cierre de turno mediante `OUTCOME_STRATEGIES` y produce la respuesta verificada; `assemble.py` construye `AssistantTurnResponseV2` y rehidrata alias.

## 3. Estrategias de cierre (`OUTCOME_STRATEGIES` en `graph.py`)

Evaluadas en orden estricto por `select_outcome`:

1. `preset_answer` — respuesta ya definida en `route_or_run` (acción estructurada con texto directo, proveedor ausente, `unsupported` u `out_of_scope`).
2. `teacher_load_amount` — solicita al usuario la cantidad de horas cuando pide subir carga sin monto.
3. `resolve_review_action` — respuesta determinista para la acción tipada `resolve_review` (`review.py`).
4. `fallback` — plantilla determinista cuando existe `fallbackReason`.
5. `structured_action` — plantilla determinista para acciones tipadas restantes.
6. `diagnosis_limit` — plantilla ante tope de iteraciones/herramientas en diagnóstico.
7. `review_resolution` — resumen de resolución en lote de observaciones docentes (`review.py`).
8. `review_observations` — listado determinista de observaciones vigentes (`review.py`).
9. `staffing` — docentes elegibles para un curso (`staffing.py`).
10. `load_cap` — respuesta normativa de tope de carga (`followups.py`).
11. `schedule_simulation` — resumen verificado de opciones CP-SAT (`writer.py`).
12. `llm_disabled` — plantilla cuando `SUM_LLM_PROVIDER=disabled`.
13. `deterministic_intent` — plantilla determinista para turnos estructurados `intent='diagnose'` o `intent='simulate'` sin opciones generadas, sin invocar al redactor LLM.
14. `llm_writer` — redactor LLM (`writer.py`) con verificador determinista de números/referencias/prohibiciones; ante fallo cae a plantilla con `AnswerVerificationError`.

## 4. Módulos de `planning-engine/assistant/`

- `contracts.py` — esquemas Pydantic estrictos (`RoutePlan`, `FollowUpAction`, `NormativeAudit`, `AssistantTurnResponseV2`, `Ledger`, `Budget`, `TurnContext`).
- `graph.py` — `StateGraph`, `OUTCOME_STRATEGIES`, `select_outcome` y `run_graph_turn`.
- `router.py` — enrutamiento one-shot a `RoutePlan` con catálogo de herramientas por especialista.
- `registry.py` — registro único, validación de argumentos, allowlist y presupuesto de herramientas (`tools/schedule.py`, `tools/entities.py`, `tools/scenario.py`, `tools/normative.py`).
- `privacy.py` — puerta de seudonimización/rehidratación y resolución difusa de docentes.
- `deterministic.py` — ejecución sin LLM para `diagnose`/`simulate`.
- `followups.py` — despacho de `FollowUpAction` y selección determinista de chips de seguimiento.
- `guard.py` — cumplimiento determinista de restricciones y anotaciones de autorización.
- `review.py` — extracción y formateo de observaciones/resolución de revisión docente.
- `staffing.py` — formateo determinista de docentes elegibles por curso.
- `writer.py` — redacción acotada, verificador de citas/cifras y plantillas de respaldo.
- `assemble.py` — ensamblaje final de traza, opciones, citas, auditoría y rehidratación de salida.

Sincronización verificada automáticamente por [test_architecture_doc_sync.py](../test_architecture_doc_sync.py).
