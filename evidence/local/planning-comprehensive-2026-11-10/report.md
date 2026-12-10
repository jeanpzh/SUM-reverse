# E2E amplio de programación académica · 2026-11-10

Estado: evaluación previa a correcciones, solicitada por el usuario. Fuente `observed`, producto local, commit b2e3b3d más el árbol de trabajo existente (selector/perfiles docentes sintéticos y ajustes del chat). No se modifica código del producto en esta tanda. Solo se agregan pruebas, habilitación de su launcher y evidencia. Se preservan `docs/design-direction.md`, pantallas del alumno, selector de módulos y todos los cambios previos sin commit.

## Resultado

Las seis suites existentes terminaron correctamente. Trece de catorce escenarios adicionales pasan; el restante reproduce una fricción UX conocida: convertir automáticamente el rail abierto en modal al estrechar la ventana. Esta última expectativa es una mejora propuesta, no una regla de negocio vigente ni una regresión frente al rediseño, cuyo propio test espera ese modal. No se presenta la tanda como totalmente verde.

| Suite existente | Resultado | Evidencia |
| --- | --- | --- |
| Asistente: retry, cancelación, selección docente, discrepancias de régimen y consejero | 15/15 | assistant/acceptance.json |
| Calidad documental de la muestra | 12 preguntas, cero fallos de criterios | answer-quality/responses.json |
| Presentación normativa e integración del consejero | 6/6 | normative/execution.log |
| Chat: historial, filtros, presentación y errores | 6/6 | chat/execution.log |
| Loading accesible y movimiento reducido | 2/2 | shimmer/execution.log |
| Rediseño: navegación, tema, tabla/semana y seis vistas a 1440/1100/800/390 | 9/9 | redesign/acceptance.json |

## Escenarios adicionales

| Escenario | Resultado |
| --- | --- |
| `empty-workspace-six-destinations` | Pasa |
| `generation-failure-can-be-retried-without-fake-proposal` | Pasa |
| `resource-modal-edit-survives-navigation` | Pasa |
| `invalid-adjustment-does-not-change-schedule` | Pasa |
| `save-network-error-preserves-work-and-retries` | Pasa |
| `advisor-saving-state-explains-global-block` | Pasa |
| `responsive-open-rail-does-not-silently-block-workspace` | Hallazgo UX reproducido |
| `mobile-menu-assistant-close-and-focus` | Pasa |
| `complete-draft-review-approval-publication-and-fork` | Pasa |
| `teacher-observation-blocks-approval` | Pasa |
| `stale-save-does-not-overwrite-newer-version` | Pasa |
| `demand-two-sources-preserve-manual-demand` | Pasa |
| `manual-valid-slot-updates-version-and-preserves-duration` | Pasa |
| `changing-demand-invalidates-saved-schedule-and-resumes-config-only` | Pasa |

El recorrido completo ejecutó acciones reales React → NestJS → Python: generación completa, guardado, recuperación tras recarga, envío a revisión, conformidad docente, cancelación de aprobación, aprobación, publicación y creación de otro borrador. La publicación anterior permaneció idéntica. También se comprobó observación docente que bloquea aprobación, HTTP 409 ante una versión obsoleta sin sobrescribir la versión más reciente, rechazo de ajuste inválido sin mutación y ajuste válido que conserva duración e incrementa versión. Cambiar demanda invalida el horario guardado y permite recuperar solo configuración.

Los fallos/retrasos de red se inyectaron explícitamente en Playwright; no son caídas naturales de servidores ni respuestas mock de éxito. La recuperación posterior llega a las APIs reales. El escritor concurrente del caso 409 se simula con un segundo request HTTP, no con dos usuarios institucionales.

## Hallazgos y prioridades

1. **P2 UX — Redimensionar abre un modal sin una nueva orden de apertura.** Con propuesta parcial y rail abierto a 1440, a 1280 el consejero sigue accesible. A 1100, 1024, 900, 720 y 390 el asistente se vuelve dialog, el body tiene pointer-events:none y el botón Consejero deja de estar expuesto por rol. Se recupera cerrando el asistente; no hay error JavaScript ni pérdida de datos. Evidencia: responsive-matrix/acceptance.json y su PNG. Candidato de reparación: conservar la intención de apertura por modo y no convertir un rail abierto en modal automáticamente; probar además apertura explícita, foco, Escape y preservación de conversación.
2. **P3 UX — El consejero no explica junto al botón por qué está desactivado al guardar.** Reproducido con petición de guardado retenida: disabled=true, aria-describedby=null, pero la cabecera sí dice «Guardando…». El botón se habilita al finalizar y su dialog abre/cierra correctamente. Es una mejora de explicación local, no un bloqueo permanente.
3. **Límite funcional confirmado, no defecto nuevo:** el consejero se ofrece para propuestas con pendientes. La afirmación anterior sobre consultar el consejero en una versión aprobada no se verificó en un estado válido: en la propuesta completa aprobada/publicada no se ofrece ese botón. No se fabricó una publicación parcial para sostener esa hipótesis.

## Bedrock real

Se repitieron las doce preguntas de calidad con Titan V2, ingesta explícita de 17 fragmentos y pgvector temporal. Preflight: 1024 dimensiones; todas las respuestas registran hybrid, cero qualityFailures y cero pageerrors. El consejero registra llm-assisted con bedrock_converse/us.amazon.nova-lite-v1:0. Las doce respuestas del chat siguen extractivas: el guard de evidencia insuficiente continúa impidiendo generación normativa sin sustento de aplicabilidad. No se interpreta recuperación híbrida como prueba de redacción generativa o vigencia.

Artefactos: bedrock/provider-preflight.json, bedrock/ingestion.json, bedrock/responses.json. La credencial se reutilizó exclusivamente desde el archivo privado autorizado y nunca se copió a estos archivos. No se registran tokens, cabeceras de autenticación ni configuración privada.

## Comprobaciones adicionales

- Backend build: pasa.
- Client build y lint: pasan; persiste aviso de chunks >500 kB.
- Client test:data: 306 pruebas pasan.
- git diff --check: pasa.

## Reproducción

Desde la raíz, después de compilar backend, para la tanda nueva:

```sh
SUM_REDESIGN_API_PORT=4446 SUM_REDESIGN_ENGINE_PORT=4447 SUM_REDESIGN_WEB_PORT=6446 SUM_REDESIGN_EVIDENCE="$PWD/evidence/local/planning-comprehensive-2026-11-10/repeat" node client/scripts/verify-planning-redesign-stack.mjs verify-planning-comprehensive.mjs
```

El launcher comprueba puertos libres, usa almacenamiento temporal propio y un entorno allowlist sin fuentes privadas ni proveedor cloud. El caso UX queda rojo mientras no se cambie el comportamiento; no se debilita su aserción para declarar éxito. Se puede filtrar mediante SUM_ASSISTANT_CASES con un nombre de escenario.

Las seis suites previas se ejecutan con el mismo launcher cambiando el último argumento por verify-planning-{assistant,answer-quality,normative,chat,shimmer,redesign}.mjs y un directorio de evidencia por suite. existing-suites.json recoge los códigos/duraciones y cada execution.log, los criterios ejecutados. La repetición cloud usa el launcher opt-in verify-planning-quality-stack.mjs, configuración privada y SUM_QUALITY_EVIDENCE independiente; consume cuota del proveedor.

## Integridad del verificador y límites

Las carpetas additional y additional-final conservan intentos iniciales incompletos. Se corrigieron errores del test, no de la aplicación: selector CSS de sectionId sin escapar, acceso al menú móvil antes de montarlo, búsqueda de un botón de preview retirado por la carga automática, uso de GET de borrador inexistente en lugar de vista-previa y la suposición equivocada de que no se puede guardar configuración sin cursos. Se evitó además un rechazo de promise sin manejar al cerrar el contexto tras un fallo. Un intento salió por SIGTERM y no se cuenta como completado. El resultado válido de la tanda completa está solo en additional-verified; la matriz responsive posterior reafirma el mismo hallazgo sin contarlo dos veces.

Esto cubre rutas y casos enumerados del producto interno, no literalmente todo estado posible. No se probaron pantallas del alumno, SUM en producción, datos privados, instalación Docker desde cero, persistencia tras reinicio del proceso, acceso externo por Tailscale ni calidad estadística general del modelo. Los stacks propios y PostgreSQL temporal se detuvieron; no se modificó ni inspeccionó el servidor del operador.
