---
name: sum-workflow
description: Orquestar solicitudes de ingeniería inversa SUM con evidencia existente, REA y Playwright, especificación de comportamientos/contratos, implementación React/NestJS y verificación integrada. Reservada únicamente para ingeniería inversa de SUM.
---

# SUM: flujo de ingeniería inversa

Hereda [AGENTS.md](../../../AGENTS.md) (privacidad `datos-reales/`, puerta de producción SUM solo lectura, honestidad de evidencia y fidelidad visual).

## Enrutamiento por etapa

1. **Ubicar y reutilizar**: resolver la funcionalidad en [cobertura](../../../docs/reverse-engineering/coverage-matrix.md) y [rutas](../../../docs/frontend/routes.md); cargar solo sus entradas en [inventario](../../../docs/reverse-engineering/existing-evidence.md), [incertidumbres](../../../docs/reverse-engineering/unknowns.md) y su especificación. Omitir etapas ya satisfechas.
2. **Fijar criterios y suficiencia**: separar evidencia SUM observada, decisiones `local-only` y resultados locales. Si un requisito obligatorio de fidelidad carece de referencia sanitizada y el acceso a producción está bloqueado, registrar `bloqueado` y detener solo sus dependencias.
3. **Ejecutar la primera etapa pendiente** (cargar solo su `SKILL.md`):

| Etapa | Skill | Salida |
| --- | --- | --- |
| Investigar comportamiento | [sum-behavior-discovery](../sum-behavior-discovery/SKILL.md) | Trazas acción → handler → red → estado en `evidence/` |
| Especificar | [sum-evidence-to-spec](../sum-evidence-to-spec/SKILL.md) | Spec en `docs/reverse-engineering/screens/` y contrato en `contracts/local-api/` |
| Implementar frontend | [sum-react-implement](../../../client/.agents/skills/sum-react-implement/SKILL.md) | Cambios en `client/` vinculados a criterios |
| Implementar backend | [sum-nestjs-implement](../../../backend/.agents/skills/sum-nestjs-implement/SKILL.md) | NestJS independiente en `backend/` con DTOs y fixtures sintéticos |
| Verificar frontend | [sum-react-verify](../../../client/.agents/skills/sum-react-verify/SKILL.md) | Dictamen funcional/visual local con límites |
| Verificar integración | [sum-fullstack-verify](../sum-fullstack-verify/SKILL.md) | Escenarios reales React → NestJS locales |

4. **Reparación y registro**: ejecutar checks deterministas antes de revisar; máximo un ciclo de reparación automático por tarea. Registrar decisiones, reutilización y estado final en `docs/reverse-engineering/workflows/<slug>.md` usando [run-record.md](references/run-record.md) y [model-routing.md](references/model-routing.md). En modo `simular`, solo registrar gates y acciones propuestas sin editar código ni ejecutar pruebas.
5. **Paralelismo**: asignar `client/` y `backend/` en paralelo solo con contrato compartido fijo y archivos disjuntos. Un solo agente posee el navegador a la vez.
