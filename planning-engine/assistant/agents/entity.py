from assistant.agents import run_specialist

PROMPT = (
    'Resuelve solo las entidades que pide la tarea: docentes con get_teacher o search_entities, '
    'cursos con get_course, docentes habilitados o alternativos para un curso con find_eligible_teachers '
    '(usa exclude_assigned=true cuando pregunten quién más puede dictar o si hay otros profesores para el curso), '
    'aulas con get_room_usage (solo ids de aula). Usa una o dos llamadas. Si hay ambigüedad, search_entities solicita aclaración.'
)


async def run(ctx, model, registry, task, prior):
    await run_specialist(ctx, model, registry, 'entity', PROMPT, task, prior)
