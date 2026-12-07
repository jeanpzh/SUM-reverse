"""Public graph regression tests with synthetic evidence and no language model."""
import asyncio
import re
from types import SimpleNamespace

import pytest

from assistant.contracts import ConversationContext
from assistant.tools import normative as normative_tool
from assistant_agent import AssistantTurnRequest, run_assistant_turn
from normative import NormativeCitation, NormativeContext, NormativeResponse, URLS
from test_assistant_agent import _sample_partial_proposal, _scope


@pytest.fixture
def retrieve(monkeypatch):
    def install(profiles):
        def query(request):
            key = (request.facultyId, request.academicPeriod, request.teacherType)
            excerpt = profiles.get(key)
            citations = [NormativeCitation(
                id='synthetic-cap', documentId='synthetic-rules', title='Reglamento sintético',
                article='Artículo 9', page=1, url=sorted(URLS)[0], excerpt=excerpt,
                sourceClass='normative', scope='FISI', reviewedAt='2026-12-04',
                effectiveFrom='2026-01-01', effectiveTo=None,
            )] if excerpt else []
            return NormativeResponse(
                question=request.question, context=NormativeContext(**request.model_dump(exclude={'question'})),
                status='supported' if citations else 'not-determined', retrievalMode='lexical-only',
                answer=excerpt or 'Sin resultados.', citations=citations, gaps=[],
            )

        monkeypatch.setattr(normative_tool, '_extractive_retriever', lambda: SimpleNamespace(query=query))

    return install


def turn(question, scope=None, **kwargs):
    return asyncio.run(run_assistant_turn(
        AssistantTurnRequest(question=question, normativeScope=scope or _scope(), **kwargs),
        env={'SUM_ASSISTANT_GRAPH': '1', 'SUM_LLM_PROVIDER': 'disabled'},
    ))


@pytest.mark.parametrize(('regime', 'chip'), [
    ('ordinario', '¿Y para un docente ordinario?'),
    ('contratado', '¿Y para un docente contratado?'),
])
def test_load_chip_names_scoped_cap_and_citation(retrieve, regime, chip):
    retrieve({('FISI', '2027-I', regime): f'Para el docente {regime}, la carga lectiva tiene un máximo de 10 horas semanales.'})
    result = turn(chip, action={'kind': 'load_cap', 'teacherType': regime})
    assert '10 h' in result.answer and 'Artículo 9' in result.answer
    assert not re.search(r'\b(?:12|20)\b', result.answer)
    assert [citation.id for citation in result.citations] == ['synthetic-cap']


@pytest.mark.parametrize('excerpt', [None, 'La revisión de la carga docente se realiza según el artículo 9.'])
def test_load_chip_reports_missing_evidence_without_digits(retrieve, excerpt):
    retrieve({('FISI', '2027-I', 'ordinario'): excerpt})
    result = turn('¿Y para un docente ordinario?', action={'kind': 'load_cap', 'teacherType': 'ordinario'})
    assert not re.search(r'\d', result.answer)
    assert any('evidencia' in gap.lower() for gap in result.gaps)


def test_load_chip_uses_the_requested_period_profile(retrieve):
    retrieve({
        ('FISI', '2027-I', 'ordinario'): 'La carga lectiva máxima es de 12 horas semanales.',
        ('FISI', '2027-II', 'ordinario'): 'La carga lectiva máxima del docente ordinario es de 8 horas semanales.',
    })
    scope = _scope().model_copy(update={'academicPeriod': '2027-II'})
    result = turn('¿Y para un docente ordinario?', scope, action={'kind': 'load_cap', 'teacherType': 'ordinario'})
    assert '8 h' in result.answer and 'Artículo 9' in result.answer
    assert '12' not in result.answer


def test_authorization_chip_quotes_the_retrieved_condition(retrieve):
    retrieve({('FISI', '2027-I', 'contratado'):
              'Para superar el máximo de 10 horas semanales se requiere autorización del Consejo.'})
    result = turn('¿Cuándo requiere autorización ampliar la carga?', _scope('contratado'), action={'kind': 'authorization_rule'})
    assert '10 h' in result.answer and 'autorización del Consejo' in result.answer
    assert 'Artículo 9' in result.answer and '12' not in result.answer


@pytest.mark.parametrize('delta', [None, 120, 240])
def test_teacher_load_chip_only_simulates_a_requested_adjustment(retrieve, delta):
    retrieve({})
    kwargs = {'proposal': _sample_partial_proposal()}
    if delta is None:
        kwargs['context'] = ConversationContext(focusedEntities=[{'kind': 'teacher', 'id': 'T-01'}])
    else:
        kwargs['action'] = {'kind': 'simulate_teacher_load', 'teacherId': 'T-01', 'deltaMinutes': delta}
    result = turn('Simular subir carga de Carlos Mendoza', **kwargs)
    adjustments = [
        (adjustment.teacherId, adjustment.nextMaxWeeklyMinutes - adjustment.previousMaxWeeklyMinutes)
        for option in result.options for patch in option.patches if patch.kind == 'increase_teacher_load'
        for adjustment in patch.adjustments
    ]
    assert adjustments == ([] if delta is None else [('T-01', delta)])
    if delta is None:
        assert result.source.fallbackReason == 'disabled'
