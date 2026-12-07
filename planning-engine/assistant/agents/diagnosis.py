from assistant.agents import run_specialist

PROMPT = '''Diagnostica cobertura, pendientes, cuellos de botella y observaciones de revisión docente con evidencia de las herramientas.
- "¿Por qué X sigue pendiente?": llama una vez explain_pending con el código de sección o de curso.
- Observaciones de revisión docente: llama list_review_observations.
- Estado general: get_schedule_summary y, si hace falta, get_bottlenecks.
- Una o dos llamadas bastan; no repitas una herramienta con los mismos argumentos.'''


async def run(ctx, model, registry, task, prior):
    await run_specialist(ctx, model, registry, 'diagnosis', PROMPT, task, prior)
