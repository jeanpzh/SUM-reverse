"""Exercise answer verification through synthetic graph turns."""
import json
from types import SimpleNamespace

import pytest

from assistant import graph
from assistant.assemble import VERIFICATION_GAP_MESSAGE
from assistant.contracts import FindEligibleTeachersAction, ResolveReviewAction, SimulateAction, ToolRecord, ToolSpec
from normative import NormativeCitation, URLS
from test_assistant_graph import Empty, FakeModel, Registry, execute, option, request


BAD_ANSWER = 'Se aplicó el cambio: 99 h/sem'
ENTITY_PLAN = {'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Resolver'}]}
SCENARIO_PLAN = {'kind': 'plan', 'steps': [{'agent': 'scenario', 'task': 'Simular'}]}


class EvidenceRegistry(Registry):
    def tools_for(self, agent):
        base = super().tools_for(agent)
        if agent == 'diagnosis':
            return [ToolSpec('list_review_observations', 'Review obs', Empty, frozenset(['diagnosis']), 'read', lambda *_: {}, lambda *_: 'Revisión')]
        if agent == 'entity':
            return [ToolSpec('find_eligible_teachers', 'Eligible', Empty, frozenset(['entity']), 'read', lambda *_: {}, lambda *_: 'Elegibles')]
        return base

    def invoke(self, ctx, agent, name, args):
        result = super().invoke(ctx, agent, name, args)
        citation = NormativeCitation(
            id='norm-sintetica', documentId='norma-sintetica', title='Norma sintética',
            article='Artículo 9', page=1, url=sorted(URLS)[0],
            excerpt='La carga máxima es de 10 horas semanales.', sourceClass='normative',
            scope='FISI', reviewedAt='2026-11-08', effectiveFrom=None, effectiveTo=None,
        )
        ctx.ledger.citations[citation.id] = citation
        if name == 'list_review_observations':
            payload = {'round': 2, 'observationCount': 1, 'observations': [{'teacher': 'DOCENTE_001', 'observation': 'Obs', 'assignedSlots': []}]}
            ctx.ledger.records[-1] = ctx.ledger.records[-1].model_copy(update={'result': payload})
            return json.dumps(payload)
        if name == 'find_eligible_teachers':
            payload = {'found': True, 'courseId': 'CS701', 'assignedTeachers': [], 'items': [], 'total': 0}
            ctx.ledger.records[-1] = ctx.ledger.records[-1].model_copy(update={'result': payload})
            return json.dumps(payload)
        if name in {'simulate_review_resolution', 'suggest_options'}:
            ctx.ledger.options['O1'] = option()
            payload = {'optionId': 'O1'}
            ctx.ledger.records[-1] = ctx.ledger.records[-1].model_copy(update={'result': payload})
            return json.dumps(payload)
        return result


@pytest.mark.parametrize('producer', [
    'resolve_review_action', 'structured_action/template', 'fallback', 'schedule_simulation_answer',
    'diagnosis-limit/template', 'llm_writer',
])
def test_rejected_producer_answer_is_replaced(producer, monkeypatch, caplog):
    model = FakeModel(ENTITY_PLAN)
    req = request()
    registry = EvidenceRegistry()

    if producer == 'resolve_review_action':
        req.action = ResolveReviewAction()
        monkeypatch.setattr(graph, 'review_resolution_answer', lambda *_: BAD_ANSWER)
    elif producer == 'structured_action/template':
        req.action = SimulateAction()
        monkeypatch.setattr(graph, 'template', lambda _: BAD_ANSWER)
    elif producer == 'fallback':
        model = FakeModel(SCENARIO_PLAN, fail_agent='simulate')
        monkeypatch.setattr(graph, 'template', lambda _: BAD_ANSWER)
    elif producer == 'schedule_simulation_answer':
        model = FakeModel(SCENARIO_PLAN)
        monkeypatch.setattr(graph, 'schedule_simulation_answer', lambda _: BAD_ANSWER)
    elif producer == 'diagnosis-limit/template':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'diagnosis', 'task': 'Diagnosticar'}]}, endless=True)
        monkeypatch.setattr(graph, 'template', lambda _: BAD_ANSWER)
    else:
        model = FakeModel(SCENARIO_PLAN, answer={'answer': BAD_ANSWER, 'usedRefs': ['F1', 'O1']})

    response, _ = execute(model, req, registry=registry)

    assert '99' not in response.answer and 'se aplicó' not in response.answer.lower()
    assert VERIFICATION_GAP_MESSAGE in response.gaps
    assert 'reasons=applied_claim, unsupported_number' in caplog.text
    assert [citation.id for citation in response.citations] == ['norm-sintetica']
    if producer != 'diagnosis-limit/template':
        assert [item.id for item in response.options] == ['O1']
    if producer == 'llm_writer':
        assert response.source.fallbackReason == 'invalid_llm_output'
        assert response.answer == (
            '**+1 sección completa** con «Profesora Sintética». Revisa el detalle y confirma si deseas aplicar.'
        )
    elif producer == 'fallback':
        assert response.source.fallbackReason == 'upstream_error'
    elif producer == 'diagnosis-limit/template':
        assert any('pendiente completar el diagnóstico' in gap for gap in response.gaps)


@pytest.mark.parametrize('producer', ['run_follow_up_action', 'review_answer', 'staffing_answer'])
def test_answer_set_during_routing_is_verified(producer, monkeypatch, caplog):
    req = request()
    if producer == 'run_follow_up_action':
        req.action = FindEligibleTeachersAction(courseId='CS701')
        monkeypatch.setattr(graph, 'run_follow_up_action', lambda *_: BAD_ANSWER)
        model = None
    elif producer == 'review_answer':
        monkeypatch.setattr(graph, 'review_answer', lambda *_: BAD_ANSWER)
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'diagnosis', 'task': 'Revisar observaciones'}]})
    else:
        monkeypatch.setattr(graph, 'staffing_answer', lambda *_: BAD_ANSWER)
        model = FakeModel(ENTITY_PLAN)

    response, _ = execute(model, req, registry=EvidenceRegistry())

    assert response.answer.startswith('No pude verificar')
    assert VERIFICATION_GAP_MESSAGE in response.gaps
    assert 'reasons=applied_claim, unsupported_number' in caplog.text


@pytest.mark.parametrize('claim', [
    'Se aplicó el cambio.', 'Quedó aplicado.', 'Se asignó.', 'Se subió.', 'Ya cambió.',
    'Se ha actualizado.', 'La propuesta ya lo cambió.', 'Lo apliqué.',
])
def test_writer_rejects_applied_claim_even_when_its_number_is_grounded(claim, caplog):
    model = FakeModel(ENTITY_PLAN, answer={'answer': f'{claim} Carga de 60 minutos.', 'usedRefs': ['F1']})

    response, _ = execute(model)

    assert response.source.fallbackReason == 'invalid_llm_output'
    assert response.gaps == [VERIFICATION_GAP_MESSAGE]
    assert 'reasons=applied_claim' in caplog.text


@pytest.mark.parametrize('text', [
    'No se aplicó. Está pendiente de aplicar.',
    'Revisa el escenario antes de aplicarlo.',
    'Revisa si conviene que se aplique el escenario.',
])
def test_writer_preserves_prose_about_pending_changes(text):
    model = FakeModel(ENTITY_PLAN, answer={'answer': text, 'usedRefs': []})

    response, _ = execute(model)

    assert response.answer == text
    assert not response.gaps


def test_verified_simulation_preserves_derived_counts():
    req = request(intent='simulate')
    req.proposal.pending = [SimpleNamespace(sectionId='S1')] * 5 + [SimpleNamespace(sectionId='S2')]

    def run(ctx, _):
        scenario = option()
        scenario.impact.currentScheduledSessions = 3
        scenario.impact.projectedScheduledSessions = 5
        scenario.impact.requiredSessions = 9
        scenario.impact.projectedCompleteSections = 3
        scenario.impact.currentCompleteSections = 2
        scenario.impact.totalSections = 7
        ctx.ledger.options[scenario.id] = scenario
        ctx.ledger.records.append(ToolRecord(callId='T1', agent='deterministic', tool='suggest_options',
            args={}, result={'options': [{'optionId': scenario.id}]}, label='Simular opciones'))

    response, _ = execute(None, req, runner=run)

    assert response.answer == (
        '**6 sesiones pendientes en 2 secciones.** «Profesora Sintética» proyecta 3 de 7 '
        'secciones completas. Quedarían 4 sesiones pendientes. Revisa el escenario antes de aplicarlo.'
    )
    assert not response.gaps
