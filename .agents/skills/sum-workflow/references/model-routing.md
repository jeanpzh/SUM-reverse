# Clasificación, planes y despacho SUM

Ver [AGENTS.md](../../../../AGENTS.md) para preferencia de delegación y `orchestrator_capabilities` para disponibilidad efectiva de modelos.

## Clasificación

| Clasificación | Disposición |
| --- | --- |
| Baja / trivial | Orquestador directo, sin workers |
| Media, especificación suficiente | Orquestador planifica en línea; un worker; orquestador integra |
| Alta o multicapa | Plan persistente → workers con archivos disjuntos en worktrees → integración → checks |
| Incertidumbre alta | Aclarar alcance con el usuario antes de planificar |
| Investigación con REA/Playwright | Orquestador; navegador secuencial (nunca dos agentes sobre la misma sesión) |

## Plan persistente

Para trabajo complejo, registrar en `docs/reverse-engineering/plans/<id>.md` cada tarea con: ID, dependencias, proveedor/modelo efectivo, archivos exclusivos, criterios de aceptación, estado (`pendiente`, `en-curso`, `verificada`, `fallida`, `bloqueada`, `simulada`) y comando/resultado real de verificación. Máximo un ciclo automático de reparación por tarea; si persiste, escalar con diagnóstico reproducible.
