"""Read the active teacher review and ground its follow-up simulations."""

import re

from assistant.privacy import fold


_DAYS = ('lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo')
_FULL_DAY = re.compile(rf'^(?:no tengo disponibilidad|no puedo(?: dictar)?) (?:el |los )?({"|".join(_DAYS)})(?=[.!?]|$)')
REVIEW_OBSERVATION_LIMIT = 5


def review_answer(review: dict) -> str:
    if review['round'] is None:
        return 'Abre una ronda de revisión docente para consultar sus observaciones.'
    if not review['observations']:
        return f"La ronda {review['round']} no tiene observaciones pendientes."

    count = review['observationCount']
    unit = 'observación pendiente' if count == 1 else 'observaciones pendientes'
    entries = [f"**Ronda {review['round']} · {count} {unit}**"]
    for item in review['observations'][:REVIEW_OBSERVATION_LIMIT]:
        entries.append(f"**{item['teacher']}** · {item['observation'][:400]}")
        slots = ', '.join(review_slot_label(slot) for slot in item['assignedSlots'][:3])
        if slots:
            suffix = ' y otros bloques' if len(item['assignedSlots']) > 3 else ''
            entries.append(f'Bloques del docente en la propuesta · {slots}{suffix}.')
    if count > REVIEW_OBSERVATION_LIMIT:
        entries.append(f'Se muestran las primeras {REVIEW_OBSERVATION_LIMIT} observaciones. Consulta la ronda para ver todas.')
    return '\n\n'.join(entries)


def review_slot_label(slot: dict) -> str:
    def clock(minutes):
        hour, minute = divmod(minutes, 60)
        return f'{hour:02}:{minute:02}'

    day = _DAYS[slot['day'] - 1].replace('miercoles', 'miércoles').replace('sabado', 'sábado')
    return f"{slot['sectionId']} ({day} {clock(slot['startMinute'])}–{clock(slot['endMinute'])})"


def full_day_review_patch(ctx, observation) -> dict | None:
    text = fold(observation.observation).strip()
    match = _FULL_DAY.match(text)
    if not match or text[match.end():].strip(' .!?') not in {'', 'necesito cambiar mi bloque'}:
        return None
    teacher = ctx.privacy.alias_for(observation.teacherId)
    if teacher is None:
        return None
    return {
        'kind': 'restrict_teacher_availability', 'teacher': teacher,
        'blocked_intervals': [{'day': _DAYS.index(match[1]) + 1, 'start_minute': 0, 'end_minute': 1440}],
    }


def review_simulation_matches(ctx, patches, impact) -> bool:
    count = len(ctx.proposal.reviewContext.conformingTeacherIds)
    if count and (impact.totalConformities != count or impact.preservedConformities != count):
        return False
    if not any(patch.kind == 'preserve_existing_assignments' for patch in patches):
        return False

    for observation in ctx.proposal.reviewContext.observations:
        match = _FULL_DAY.match(fold(observation.observation).strip())
        if not match:
            continue
        day = _DAYS.index(match[1]) + 1
        if not any(
            patch.kind == 'restrict_teacher_availability' and patch.teacherId == observation.teacherId
            and any(slot.day == day and slot.startMinute == 0 and slot.endMinute == 1440 for slot in patch.blockedIntervals)
            for patch in patches
        ):
            return False
    return True

def review_resolution_answer(ctx, result: dict) -> str:
    from assistant.writer import template

    if result.get('optionId') in ctx.ledger.options:
        return 'La simulación está pendiente de aplicar. ' + template(ctx)
    if result.get('status') == 'no_observations':
        return review_answer({'round': result['round'], 'observations': []})
    if result.get('status') == 'needs_interpretation':
        return ('La acción directa admite observaciones de indisponibilidad por día completo. '
                'Consulta por texto libre para interpretar las demás observaciones o revísalas manualmente.')
    return 'No pude verificar una simulación que atienda las observaciones y conserve las conformidades.'
