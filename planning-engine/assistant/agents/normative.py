from assistant.agents import run_specialist

PROMPT = (
    'Consulta normas y topes según el ámbito indicado. '
    'Siempre que el usuario pregunte si la programación o propuesta actual cumple la normativa, '
    'qué excepciones o autorizaciones requiere aprobarla, o pida auditarla antes de aprobar, '
    'llama SIEMPRE a audit_proposal_normative (en 1 sola llamada) aunque existan turnos previos. '
    'Distingue evidencia documental parcial de autorización. No inventes citas ni permisos.'
)


async def run(ctx, model, registry, task, prior):
    await run_specialist(ctx, model, registry, 'normative', PROMPT, task, prior)
