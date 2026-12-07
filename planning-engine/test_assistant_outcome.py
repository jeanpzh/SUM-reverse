from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from assistant import graph
from assistant.contracts import (
    Budget,
    ResolveReviewAction,
    RouteStep,
    SimulateAction,
    ToolRecord,
    ToolSpec,
    TurnContext,
)
from assistant.graph import OUTCOME_STRATEGIES, TurnOutcome, _writer, select_outcome
from assistant.tools.scenario import TEACHER_LOAD_AMOUNT_QUESTION
from normative import NormativeCitation, URLS
from test_assistant_graph import Empty, FakeModel, Privacy, Registry, execute, option, request


class OutcomeRegistry(Registry):
    def __init__(self, *, tool_overrides=None, set_load_amount_needed=False):
        super().__init__()
        self.tool_overrides = dict(tool_overrides or {})
        self.set_load_amount_needed = set_load_amount_needed

    def tools_for(self, agent):
        tool_name = self.tool_overrides.get(agent)
        if tool_name:
            return [ToolSpec(tool_name, 'Synthetic outcome tool', Empty, frozenset([agent]), 'read', lambda *_: {}, lambda *_: 'Consulta')]
        return super().tools_for(agent)

    def invoke(self, ctx, agent, name, args):
        result = super().invoke(ctx, agent, name, args)
        if self.set_load_amount_needed:
            ctx.cache['teacher_load_amount_needed'] = True
        if name == 'simulate_review_resolution':
            ctx.ledger.options['O1'] = option()
            payload = {'optionId': 'O1'}
            ctx.ledger.records[-1] = ctx.ledger.records[-1].model_copy(update={'result': payload})
            return json.dumps(payload)
        if name == 'list_review_observations':
            payload = {'round': 2, 'observationCount': 1, 'observations': [{'teacher': 'DOCENTE_001', 'observation': 'Sin disponibilidad lunes', 'assignedSlots': []}]}
            ctx.ledger.records[-1] = ctx.ledger.records[-1].model_copy(update={'result': payload})
            return json.dumps(payload)
        if name == 'find_eligible_teachers':
            payload = {'found': True, 'courseId': 'CS701', 'assignedTeachers': [], 'items': [], 'total': 0}
            ctx.ledger.records[-1] = ctx.ledger.records[-1].model_copy(update={'result': payload})
            return json.dumps(payload)
        if name == 'get_load_cap':
            citation = NormativeCitation(
                id='synthetic-cap', documentId='norma-sintetica', title='Norma sintética',
                article='Artículo 9', page=1, url=sorted(URLS)[0],
                excerpt='La carga lectiva máxima es de 10 horas semanales.', sourceClass='normative',
                scope='FISI', reviewedAt='2026-11-08', effectiveFrom=None, effectiveTo=None,
            )
            ctx.ledger.citations[citation.id] = citation
            payload = {
                'status': 'supported',
                'loadCap': {'statement': 'La carga lectiva máxima es de 10 horas semanales.', 'citationId': citation.id},
            }
            ctx.ledger.records[-1] = ctx.ledger.records[-1].model_copy(update={'result': payload})
            return json.dumps(payload)
        if name == 'suggest_options':
            ctx.ledger.options['O1'] = option()
            payload = {'options': [{'optionId': 'O1'}]}
            ctx.ledger.records[-1] = ctx.ledger.records[-1].model_copy(update={'result': payload})
            return json.dumps(payload)
        return result


def _run_case(name: str):
    if name == 'preset_answer':
        model = FakeModel({'kind': 'unsupported', 'unsupportedReason': 'Operación sintética'})
        return execute(model)

    if name == 'teacher_load_amount':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'scenario', 'task': 'Aclarar carga'}]})
        return execute(model, registry=OutcomeRegistry(set_load_amount_needed=True))

    if name == 'resolve_review_action':
        req = request()
        req.action = ResolveReviewAction()
        return execute(None, req=req, registry=OutcomeRegistry())

    if name == 'fallback':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'scenario', 'task': 'Simular'}]}, fail_agent='simulate')
        return execute(model, registry=OutcomeRegistry())

    if name == 'structured_action':
        req = request()
        req.action = SimulateAction()
        req.proposal.pending = [SimpleNamespace(sectionId='S1')]
        return execute(None, req=req, registry=OutcomeRegistry())

    if name == 'diagnosis_limit':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'diagnosis', 'task': 'Diagnosticar'}]}, endless=True)
        return execute(model, registry=OutcomeRegistry())

    if name == 'review_resolution':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'scenario', 'task': 'Resolver revisión'}]})
        return execute(model, registry=OutcomeRegistry(tool_overrides={'scenario': 'simulate_review_resolution'}))

    if name == 'review_observations':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'diagnosis', 'task': 'Leer observaciones'}]})
        return execute(model, registry=OutcomeRegistry(tool_overrides={'diagnosis': 'list_review_observations'}))

    if name == 'staffing':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Docentes habilitados'}]})
        return execute(model, registry=OutcomeRegistry(tool_overrides={'entity': 'find_eligible_teachers'}))

    if name == 'load_cap':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'normative', 'task': 'Tope de carga'}]})
        return execute(model, registry=OutcomeRegistry(tool_overrides={'normative': 'get_load_cap'}))

    if name == 'schedule_simulation':
        req = request(intent='simulate')
        req.proposal.pending = [SimpleNamespace(sectionId='S1')]

        def runner(ctx, _intent):
            reg.invoke(ctx, 'deterministic', 'suggest_options', {})

        reg = OutcomeRegistry()
        return execute(None, req=req, registry=reg, runner=runner)

    if name == 'llm_disabled':
        req = request(intent='diagnose')

        def runner(ctx, _intent):
            reg.invoke(ctx, 'deterministic', 'get_schedule_summary', {})

        reg = OutcomeRegistry()
        return execute(None, req=req, registry=reg, env={'SUM_LLM_PROVIDER': 'disabled'}, runner=runner)

    if name == 'deterministic_intent':
        req = request(intent='diagnose')

        def runner(ctx, _intent):
            reg.invoke(ctx, 'deterministic', 'get_schedule_summary', {})

        reg = OutcomeRegistry()
        model = FakeModel({'kind': 'unsupported'}, answer={'answer': 'NO_USAR_LLM', 'followUps': [], 'usedRefs': ['F1']})
        return execute(model, req=req, registry=reg, runner=runner)

    if name == 'llm_writer':
        model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Consultar docente'}]})
        return execute(model, registry=OutcomeRegistry())

    raise AssertionError(f'Unhandled strategy case: {name}')


ALL_STRATEGY_NAMES = [
    'preset_answer',
    'teacher_load_amount',
    'resolve_review_action',
    'fallback',
    'structured_action',
    'diagnosis_limit',
    'review_resolution',
    'review_observations',
    'staffing',
    'load_cap',
    'schedule_simulation',
    'llm_disabled',
    'deterministic_intent',
    'llm_writer',
]


def test_strategy_table_names_are_unique_and_fully_covered():
    names = [strategy.name for strategy in OUTCOME_STRATEGIES]
    assert len(names) == len(set(names))
    assert names == ALL_STRATEGY_NAMES
    assert names[-1] == 'llm_writer'


def test_outcome_preset_answer(monkeypatch):
    seen = []
    orig_assemble = graph.assemble

    def spy_assemble(ctx, *args, **kwargs):
        seen.append(ctx.cache.get('outcome'))
        return orig_assemble(ctx, *args, **kwargs)

    monkeypatch.setattr(graph, 'assemble', spy_assemble)
    response, registry = _run_case('preset_answer')
    assert registry.context is None
    assert seen == ['preset_answer']
    assert 'no está disponible' in response.answer


def test_outcome_teacher_load_amount():
    response, registry = _run_case('teacher_load_amount')
    assert registry.context.cache['outcome'] == 'teacher_load_amount'
    assert response.answer == TEACHER_LOAD_AMOUNT_QUESTION


def test_outcome_resolve_review_action():
    response, registry = _run_case('resolve_review_action')
    assert registry.context.cache['outcome'] == 'resolve_review_action'
    assert 'pendiente de aplicar' in response.answer


def test_outcome_fallback():
    response, registry = _run_case('fallback')
    assert registry.context.cache['outcome'] == 'fallback'
    assert response.source.fallbackReason == 'upstream_error'


def test_outcome_structured_action():
    response, registry = _run_case('structured_action')
    assert registry.context.cache['outcome'] == 'structured_action'
    assert response.source.fallbackReason is None
    assert 'sesión pendiente' in response.answer


def test_outcome_diagnosis_limit():
    response, registry = _run_case('diagnosis_limit')
    assert registry.context.cache['outcome'] == 'diagnosis_limit'
    assert all(step.agent != 'writer' for step in response.trace)


def test_outcome_review_resolution():
    response, registry = _run_case('review_resolution')
    assert registry.context.cache['outcome'] == 'review_resolution'
    assert 'pendiente de aplicar' in response.answer


def test_outcome_review_observations():
    response, registry = _run_case('review_observations')
    assert registry.context.cache['outcome'] == 'review_observations'
    assert 'Ronda 2' in response.answer


def test_outcome_staffing():
    response, registry = _run_case('staffing')
    assert registry.context.cache['outcome'] == 'staffing'
    assert 'CS701' in response.answer


def test_outcome_load_cap():
    response, registry = _run_case('load_cap')
    assert registry.context.cache['outcome'] == 'load_cap'
    assert '10 horas semanales' in response.answer


def test_outcome_schedule_simulation():
    response, registry = _run_case('schedule_simulation')
    assert registry.context.cache['outcome'] == 'schedule_simulation'
    assert 'sesión pendiente' in response.answer


def test_outcome_llm_disabled():
    response, registry = _run_case('llm_disabled')
    assert registry.context.cache['outcome'] == 'llm_disabled'
    assert all(step.agent != 'writer' for step in response.trace)


def test_outcome_deterministic_intent():
    response, registry = _run_case('deterministic_intent')
    assert registry.context.cache['outcome'] == 'deterministic_intent'
    assert response.source.mode == 'autonomous-deterministic'
    assert 'NO_USAR_LLM' not in response.answer
    assert all(step.agent != 'writer' for step in response.trace)


@pytest.mark.parametrize('intent', ['diagnose', 'simulate'])
def test_structured_diagnose_and_simulate_with_zero_options_never_call_llm_writer(intent):
    writer_calls = 0

    class SpyWriterModel(FakeModel):
        def with_structured_output(self, schema):
            base = super().with_structured_output(schema)

            class Wrapped:
                async def ainvoke(self, messages):
                    nonlocal writer_calls
                    writer_calls += 1
                    return await base.ainvoke(messages)

            return Wrapped()

    req = request(intent=intent)
    req.proposal.pending = [SimpleNamespace(sectionId='CS701-S1')]

    seen_ctx = []

    def runner(ctx, _action):
        seen_ctx.append(ctx)
        ctx.ledger.facts['F1'] = {'pendingSessions': 1, 'solverStatus': 'search-limit'}

    response, _registry = execute(SpyWriterModel({'kind': 'unsupported'}), req=req, registry=OutcomeRegistry(), runner=runner)
    assert writer_calls == 0
    assert response.source.mode == 'autonomous-deterministic'
    assert seen_ctx[0].cache['outcome'] == 'deterministic_intent'
    assert 'imposible' not in response.answer.lower()
    assert 'se aplicó' not in response.answer.lower()
    assert all(step.agent != 'writer' for step in response.trace)


def test_outcome_llm_writer():
    response, registry = _run_case('llm_writer')
    assert registry.context.cache['outcome'] == 'llm_writer'
    assert response.trace[-1].agent == 'writer'
    assert 'Profesora Sintética' in response.answer


@pytest.mark.parametrize('strategy_name', ALL_STRATEGY_NAMES)
def test_exactly_one_strategy_produces_per_representative_turn(strategy_name, monkeypatch):
    called: list[str] = []
    recorded_outcomes: list[str] = []

    def wrap(strategy: TurnOutcome) -> TurnOutcome:
        def wrapped_produce(state, ctx):
            called.append(strategy.name)
            return strategy.produce(state, ctx)

        return TurnOutcome(strategy.name, strategy.matches, wrapped_produce)

    monkeypatch.setattr(graph, 'OUTCOME_STRATEGIES', tuple(wrap(s) for s in OUTCOME_STRATEGIES))
    orig_assemble = graph.assemble

    def spy_assemble(ctx, *args, **kwargs):
        recorded_outcomes.append(ctx.cache.get('outcome'))
        return orig_assemble(ctx, *args, **kwargs)

    monkeypatch.setattr(graph, 'assemble', spy_assemble)

    _run_case(strategy_name)

    assert called == [strategy_name]
    assert recorded_outcomes == [strategy_name]


def _bare_ctx(*, env=None) -> TurnContext:
    req = request()
    req.proposal.pending = [SimpleNamespace(sectionId='S1')]
    return TurnContext(
        question=req.question, intent='auto', normativeScope=req.normativeScope,
        focusedSectionId=None, previousTurns=[], incomingContext=None, proposal=req.proposal,
        privacy=Privacy(), budget=Budget(deadline_monotonic=1e9), env=dict(env or {}),
    )


def test_table_order_determinism_on_overlapping_conditions(monkeypatch):
    cases = [
        (
            'preset_answer',
            {'answer': 'Respuesta previa', 'structured_action': True, 'source': {'mode': 'autonomous-deterministic', 'fallbackReason': 'timeout'}},
            {'teacher_load_amount_needed': True},
            {'SUM_LLM_PROVIDER': 'disabled'},
            [],
            [],
        ),
        (
            'teacher_load_amount',
            {'structured_action': True, 'action': ResolveReviewAction(), 'source': {'mode': 'autonomous-deterministic', 'fallbackReason': 'timeout'}},
            {'teacher_load_amount_needed': True},
            {},
            [ToolRecord(callId='T1', agent='deterministic', tool='simulate_review_resolution', args={}, result={'optionId': 'O1'}, label='Revisión')],
            [],
        ),
        (
            'resolve_review_action',
            {'structured_action': True, 'action': ResolveReviewAction(), 'source': {'mode': 'autonomous-deterministic', 'fallbackReason': 'timeout'}},
            {},
            {},
            [ToolRecord(callId='T1', agent='deterministic', tool='simulate_review_resolution', args={}, result={'status': 'no_observations', 'round': 1}, label='Revisión')],
            [],
        ),
        (
            'fallback',
            {'structured_action': True, 'steps': [RouteStep(agent='diagnosis', task='Diagnosticar')], 'source': {'mode': 'autonomous-deterministic', 'fallbackReason': 'timeout'}},
            {},
            {},
            [],
            ['specialist_model_limit: diagnosis'],
        ),
        (
            'diagnosis_limit',
            {'steps': [RouteStep(agent='diagnosis', task='Diagnosticar')], 'source': {'mode': 'llm-assisted'}},
            {},
            {},
            [ToolRecord(callId='T1', agent='diagnosis', tool='list_review_observations', args={}, result={'round': 1, 'observationCount': 0, 'observations': []}, label='Revisión')],
            ['specialist_tool_limit: diagnosis'],
        ),
        (
            'review_observations',
            {'steps': [RouteStep(agent='diagnosis', task='Leer')], 'source': {'mode': 'llm-assisted'}},
            {},
            {'SUM_LLM_PROVIDER': 'disabled'},
            [
                ToolRecord(callId='T1', agent='diagnosis', tool='list_review_observations', args={}, result={'round': 1, 'observationCount': 0, 'observations': []}, label='Revisión'),
                ToolRecord(callId='T2', agent='scenario', tool='suggest_options', args={}, result={'options': []}, label='Simular'),
            ],
            [],
        ),
        (
            'schedule_simulation',
            {'steps': [], 'source': {'mode': 'autonomous-deterministic'}},
            {},
            {'SUM_LLM_PROVIDER': 'disabled'},
            [ToolRecord(callId='T1', agent='deterministic', tool='suggest_options', args={}, result={'options': []}, label='Simular')],
            [],
        ),
    ]

    for expected, state_fields, cache_fields, env, records, gaps in cases:
        ctx = _bare_ctx(env=env)
        ctx.cache.update(cache_fields)
        ctx.ledger.records.extend(records)
        ctx.ledger.gaps.extend(gaps)
        state = {'ctx': ctx, **state_fields}

        matching = [strategy.name for strategy in OUTCOME_STRATEGIES if strategy.matches(state, ctx)]
        assert len(matching) >= 2, f'Expected overlapping predicates for {expected}, got {matching}'
        assert matching[0] == expected
        assert select_outcome(state, ctx).name == expected

        called: list[str] = []

        def wrap(strategy: TurnOutcome) -> TurnOutcome:
            def wrapped_produce(s, c):
                called.append(strategy.name)
                return strategy.produce(s, c)
            return TurnOutcome(strategy.name, strategy.matches, wrapped_produce)

        monkeypatch.setattr(graph, 'OUTCOME_STRATEGIES', tuple(wrap(s) for s in OUTCOME_STRATEGIES))
        result = asyncio.run(_writer(state))
        assert called == [expected]
        assert result['outcome'] == expected
        assert ctx.cache['outcome'] == expected


def test_single_step_deterministic_strategies_are_pairwise_mutually_exclusive():
    single_step_names = {'review_resolution', 'review_observations', 'staffing', 'load_cap'}
    single_step_strategies = [s for s in OUTCOME_STRATEGIES if s.name in single_step_names]
    records = [
        ToolRecord(callId='T1', agent='scenario', tool='simulate_review_resolution', args={}, result={'status': 'no_observations', 'round': 1}, label='R'),
        ToolRecord(callId='T2', agent='diagnosis', tool='list_review_observations', args={}, result={'round': 1, 'observationCount': 0, 'observations': []}, label='O'),
        ToolRecord(callId='T3', agent='entity', tool='find_eligible_teachers', args={}, result={'found': True, 'courseId': 'CS701', 'assignedTeachers': [], 'items': [], 'total': 0}, label='S'),
        ToolRecord(callId='T4', agent='normative', tool='get_load_cap', args={}, result={'status': 'supported', 'loadCap': None}, label='L'),
    ]
    for agent in ('scenario', 'diagnosis', 'entity', 'normative'):
        ctx = _bare_ctx()
        ctx.ledger.records.extend(records)
        state = {'ctx': ctx, 'steps': [RouteStep(agent=agent, task='Tarea')], 'source': {'mode': 'llm-assisted'}}
        matched = [s.name for s in single_step_strategies if s.matches(state, ctx)]
        assert len(matched) == 1, f'Agent {agent} matched {matched}'


def _clarification():
    from assistant.contracts import Clarification
    return Clarification(question='¿Cuál docente?', candidates=[
        {'kind': 'teacher', 'id': 'T-01', 'label': 'DOCENTE_001'},
        {'kind': 'teacher', 'id': 'T-02', 'label': 'DOCENTE_002'},
    ])


def test_pending_clarification_outranks_simulation_summary():
    ctx = _bare_ctx()
    ctx.ledger.records.append(ToolRecord(callId='T1', agent='scenario', tool='suggest_options', args={},
                                         result={'options': []}, label='Simular'))
    ctx.ledger.clarification = _clarification()
    state = {'ctx': ctx, 'steps': [], 'source': {'mode': 'llm-assisted'}}
    assert select_outcome(state, ctx).name != 'schedule_simulation'


def test_resolve_review_action_ignores_errored_simulation_records():
    ctx = _bare_ctx()
    ctx.ledger.records.append(ToolRecord(callId='T1', agent='deterministic', tool='simulate_review_resolution',
                                         args={}, result={'error': 'solver_failed'}, label='Revisión'))
    state = {'ctx': ctx, 'structured_action': True, 'action': ResolveReviewAction(),
             'source': {'mode': 'autonomous-deterministic'}}
    assert select_outcome(state, ctx).name == 'structured_action'


def test_non_container_tool_results_do_not_crash_strategy_selection():
    ctx = _bare_ctx()
    ctx.ledger.records.append(ToolRecord(callId='T1', agent='entity', tool='find_eligible_teachers',
                                         args={}, result=None, label='Consulta'))
    state = {'ctx': ctx, 'steps': [RouteStep(agent='entity', task='Buscar')], 'source': {'mode': 'llm-assisted'}}
    assert select_outcome(state, ctx).name == 'llm_writer'


def test_unconfigured_writer_reports_not_configured(monkeypatch):
    ctx = _bare_ctx()
    monkeypatch.setattr(graph, 'role_model', lambda *_: (None, None))
    state = {'ctx': ctx, 'steps': [], 'source': {'mode': 'llm-assisted', 'providerLabel': 'router'}}
    result = asyncio.run(graph._produce_llm_writer(state, ctx))
    assert result['source']['fallbackReason'] == 'not_configured'
    assert result['answer']
