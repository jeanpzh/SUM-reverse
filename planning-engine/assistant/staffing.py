"""Render verified course staffing results."""


def staffing_answer(candidates: dict, exclude_assigned: bool, course: dict | None = None) -> str:
    if not candidates['found']:
        return 'Ese código de curso no figura en la propuesta activa. Confirma el código o revisa los cursos seleccionados.'

    course_id = candidates['courseId']
    parts = []
    if course:
        count = course['assignedTeacherCount']
        if count == 1:
            parts.append(f"**{course_id}** tiene un docente asignado ({course['assignedTeachers'][0]}).")
        elif count:
            parts.append(f'**{course_id}** tiene {count} docentes asignados.')
        else:
            parts.append(f'**{course_id}** aún no tiene docentes asignados.')
        parts.append('Con esta consulta no puedo confirmar la causa de esa distribución.')
    else:
        parts.append(f'**Candidatos para {course_id}**')
        if not exclude_assigned and candidates['assignedTeachers']:
            parts.append(f"Docentes asignados: {', '.join(candidates['assignedTeachers'])}.")

    if not candidates['total']:
        others = 'otros ' if exclude_assigned else ''
        parts.append(f'No encontré {others}docentes habilitados para el curso en la propuesta ni en el catálogo de referencia.')
        return '\n\n'.join(parts)

    active = [f"{row['teacher']} ({row['spareMinutes']} min libres por semana)"
              for row in candidates['items'] if not row['inReferenceOnly']]
    reference = [row['teacher'] for row in candidates['items'] if row['inReferenceOnly']]
    if active:
        parts.append(f"Docentes habilitados en la propuesta: {', '.join(active)}.")
    if reference:
        parts.append(f"En el catálogo de referencia: {', '.join(reference)}. Su carga está por verificar.")
    shown = len(candidates['items'])
    if shown < candidates['total']:
        parts.append(f"Se muestran {shown} de {candidates['total']} candidatos.")
    if active:
        parts.append('Falta comprobar si alguno puede cubrir la franja requerida.')
    if reference and not course:
        parts.append('Puedo simular la incorporación al borrador de un docente de referencia. Indícame a quién quieres evaluar.')
    return '\n\n'.join(parts)
