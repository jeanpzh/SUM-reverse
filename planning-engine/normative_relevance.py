"""Bounded query normalization and evidence facets, independent of article IDs.

These aliases help retrieval; they never establish applicability or supply facts.
"""
from functools import lru_cache
import re
import unicodedata

_FOLLOWUP_RE = re.compile(r'\b(eso|esa|ese|lo anterior|en ese caso|en tal caso)\b')
_EXPLICIT_SUBJECT_RE = re.compile(r'\b(minutos?|duracion|renacyt|maestria|doctorado|sueldo|salario|remuneracion|posgrado|carga|horas?|programacion|horario|asignacion|planificacion)\b')
_PROF_RE = re.compile(r'\bprofesor(?:a|es|as)?\b')
_NOMB_RE = re.compile(r'\bnombrad[oa]s?\b')
_CLASES_RE = re.compile(r'\bclases?\b')
_TC_RE = re.compile(r'\btiempo completo\b')
_HORAS_CLASES_RE = re.compile(r'\b(horas?|clases?)\b')
_PRACTICAL_RE = re.compile(r'\b(ponerle|asignar|darle|asumir|permitid|puedo|maxim|limite)')

_SALARY_RE = re.compile(r'\b(sueldo|salario|salarial|salariales|haberes|remuneracion|remuneraciones)\b')
_ACADEMIC_RE = re.compile(r'\b(carga|lectiva|clases|posgrado|postgrado)\b')
_PAYROLL_RE = re.compile(r'\b(calcul\w*|aumento|escala|fecha|pagara|cuando)\b')
_MIN_DUR_RE = re.compile(r'\b(minutos?|duracion|dura)\b')
_HORA_ACAD_RE = re.compile(r'\b(hora|lectiva|academica)\b')
_RESEARCH_RE = re.compile(r'\b(renacyt|investigador|vrip)\b')
_STUDIES_RE = re.compile(r'\b(maestria|doctorado)\b')
_POSGRADO_RE = re.compile(r'\b(posgrado|postgrado)\b')
_PAID_RE = re.compile(r'\b(pago|pagan|recibo|remuneracion|adicional|cuentan)\b')
_APPROVAL_RE = re.compile(r'\b(aprueba|aprueban|aprobacion|formaliza|formalizan)\b')
_LOAD_ACTION_RE = re.compile(r'\b(maxim|limite|ponerle|darle|dar|puedo|asignar|superar|exceder)')
_LOAD_TARGET_RE = re.compile(r'\b(horas?|carga|clases?)\b')

_SPECIAL_BASE_RE = re.compile(r'\b(maestria|doctorado|decanos)\b')
_SPECIAL_FULL_RE = re.compile(r'\b(maestria|doctorado|decanos|posgrado|postgrado)\b')

_EVIDENCE_PATTERNS = {
    'salary': re.compile(r'\b(sueldo|salario|salarial|salariales|escala remunerativa)\b'),
    'hour': re.compile(r'\bminutos\b.*\b(hora|lectiva|academica)\b|\b(hora|lectiva|academica)\b.*\bminutos\b'),
    'research': re.compile(r'\brenacyt\b'),
    'studies': re.compile(r'\b(maestria|doctorado)\b'),
    'paid-teaching': re.compile(r'\bposgrado\b.*\b(pago|retribucion|remuneracion)\b'),
    'approval': re.compile(r'\b(aprobacion|aprobadas|aprobar)\b.*\b(resolucion|consejo)\b|\bconsejo\b.*\b(aprobacion|aprobadas|aprobar)\b'),
    'load': re.compile(r'\bmaxim[oa]\b.*\b(horas|carga|lectiva)\b|\b(horas|carga|lectiva)\b.*\bmaxim[oa]\b'),
}


@lru_cache(maxsize=512)
def normalized(text: str) -> str:
    lowered = text.lower()
    if lowered.isascii():
        return lowered
    return ''.join(c for c in unicodedata.normalize('NFKD', lowered) if not unicodedata.combining(c))


@lru_cache(maxsize=512)
def ambiguous_followup(question: str) -> bool:
    text = normalized(question)
    return bool(_FOLLOWUP_RE.search(text) and not _EXPLICIT_SUBJECT_RE.search(text))


def contextual_question(question, previous=None):
    """Resolve only explicit anaphora, leaving new subjects independent."""
    if previous and ambiguous_followup(question):
        return previous, True
    return question, False


@lru_cache(maxsize=512)
def retrieval_question(question: str) -> str:
    text = normalized(question)
    additions = []
    if _PROF_RE.search(text):
        additions.append('docente')
    if _NOMB_RE.search(text):
        additions.append('ordinario')
    if _CLASES_RE.search(text):
        additions.append('actividad lectiva')
    if _TC_RE.search(text):
        additions.append('TC')
    if _HORAS_CLASES_RE.search(text) and _PRACTICAL_RE.search(text):
        additions.append('máximo carga lectiva horas semanales')
    return ' '.join([question, *additions]) if additions else question


@lru_cache(maxsize=512)
def facets(question: str):
    text = normalized(question)
    salary = _SALARY_RE.search(text)
    academic = _ACADEMIC_RE.search(text)
    payroll = _PAYROLL_RE.search(text)
    if salary and (payroll or not academic):
        return 'salary'
    if _MIN_DUR_RE.search(text) and _HORA_ACAD_RE.search(text):
        return 'hour'
    if _RESEARCH_RE.search(text):
        return 'research'
    if _STUDIES_RE.search(text):
        return 'studies'
    if _POSGRADO_RE.search(text) and _PAID_RE.search(text):
        return 'paid-teaching'
    if _APPROVAL_RE.search(text):
        return 'approval'
    if _LOAD_ACTION_RE.search(text) and _LOAD_TARGET_RE.search(text):
        return 'load'
    return None


@lru_cache(maxsize=512)
def evidence_matches(facet, excerpt):
    if not facet:
        return False
    return bool(_EVIDENCE_PATTERNS[facet].search(normalized(excerpt)))


@lru_cache(maxsize=512)
def _is_special_load_doc(excerpt: str, allow_posgrado: bool) -> bool:
    pattern = _SPECIAL_BASE_RE if allow_posgrado else _SPECIAL_FULL_RE
    return bool(pattern.search(normalized(excerpt)))


def focus_documents(documents, facet, question=''):
    """Require a requested subject when it has an explicit corpus vocabulary.

    A nearest vector is not sufficient evidence for a known, absent subject.
    Unknown subjects keep the existing semantic path rather than an allowlist.
    """
    if facet is None:
        return documents[:4]
    focused = [d for d in documents if evidence_matches(facet, d.page_content)]
    if facet == 'load':
        allow_posgrado = bool(_POSGRADO_RE.search(normalized(question)))
        general = [d for d in focused if not _is_special_load_doc(d.page_content, allow_posgrado)]
        if general:
            focused = general
    return focused[:2]
