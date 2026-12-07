import asyncio
import json
from types import SimpleNamespace

import pytest
from langchain_core.messages import AIMessage, ToolMessage
from pydantic import BaseModel, ConfigDict

from assistant.contracts import (ActionChip, AssistantTurnResponseV2, Clarification, ConversationContext, EntityRef,
    RoutePlan, ScenarioOption, ToolRecord, ToolSpec)
from assistant.graph import _run_graph_turn
from normative import NormativeContext


class Privacy:
    def pseudonymize_text(self, text):
        return text.replace('Profesora Sintética', 'DOCENTE_001')

    def sanitize(self, value):
        if isinstance(value, str):
            return self.pseudonymize_text(value)
        if isinstance(value, list):
            return [self.sanitize(v) for v in value]
        if isinstance(value, dict):
            return {k: self.sanitize(v) for k, v in value.items()}
        return value

    def alias_for(self, value):
        return 'DOCENTE_001' if value == 'synthetic-teacher' else None

    def resolve_alias(self, value):
        return 'synthetic-teacher' if value == 'DOCENTE_001' else None

    def rehydrate_text(self, value):
        return value.replace('DOCENTE_001', 'Profesora Sintética')


class Empty(BaseModel):
    model_config = ConfigDict(extra='forbid')


def option():
    return ScenarioOption(id='O1', label='DOCENTE_001', summary='Simulación verificada',
        recommendationIds=[], patches=[{'kind': 'enable_planning_window', 'allowSaturday': True}],
        impact=dict(currentScheduledSessions=0, projectedScheduledSessions=1, requiredSessions=1,
            currentCompleteSections=0, projectedCompleteSections=1, totalSections=1,
            recommendationIds=[], solverStatus='complete'), details=['DOCENTE_001'])


class Registry:
    def __init__(self):
        self.calls = []
        self.context = None

    def tools_for(self, agent):
        name = {'entity': 'search_entities', 'scenario': 'simulate',
            'diagnosis': 'get_schedule_summary', 'normative': 'get_load_cap'}[agent]
        return [ToolSpec(name, 'Synthetic test tool', Empty, frozenset([agent]), 'read', lambda *_: {}, lambda *_: 'Consulta')]

    def invoke(self, ctx, agent, name, args):
        self.context = ctx
        self.calls.append((agent, name))
        ctx.budget.tool_calls += 1
        fact_id = f'F{len(ctx.ledger.facts) + 1}'
        ctx.ledger.facts[fact_id] = {'teacher': 'DOCENTE_001', 'minutes': 60}
        if agent == 'entity':
            ctx.ledger.focusedEntities.append(EntityRef(kind='teacher', id='synthetic-teacher'))
        if name == 'simulate':
            ctx.ledger.options['O1'] = option()
        ctx.ledger.records.append(ToolRecord(callId=f'T{len(self.calls)}', agent=agent,
            tool=name, args=args, result={'factId': fact_id}, label='Consulta DOCENTE_001'))
        return json.dumps({'factId': fact_id, 'teacher': 'DOCENTE_001'})


class FakeModel:
    def __init__(self, plan, *, answer=None, bad_tool=False, endless=False, delay=0, fail_agent=None, batch_size=1):
        self.plan = plan
        self.answer = answer or {'answer': 'DOCENTE_001 tiene 60 minutos.', 'followUps': [], 'usedRefs': ['F1']}
        self.bad_tool = bad_tool
        self.endless = endless
        self.delay = delay
        self.fail_agent = fail_agent
        self.batch_size = batch_size
        self.messages = []
        self.routing = 0
        self.active = 0
        self.max_active = 0
        self.agent_inputs = []

    def with_structured_output(self, schema):
        parent = self

        class Structured:
            async def ainvoke(self, messages):
                parent.messages.append(messages)
                if schema is RoutePlan:
                    parent.routing += 1
                    if parent.delay:
                        await asyncio.sleep(parent.delay)
                    if isinstance(parent.plan, Exception):
                        raise parent.plan
                    return parent.plan
                return parent.answer
        return Structured()

    def bind_tools(self, tools):
        parent = self
        count = 0

        class Bound:
            async def ainvoke(self, messages):
                nonlocal count
                parent.messages.append(list(messages))
                parent.agent_inputs.append(messages[1]['content'])
                parent.active += 1
                parent.max_active = max(parent.max_active, parent.active)
                await asyncio.sleep(0.002)
                parent.active -= 1
                count += 1
                if parent.fail_agent == tools[0].name and count > 1:
                    raise RuntimeError('Synthetic specialist failure')
                if count == 1 or parent.endless:
                    names = [tools[0].name] * parent.batch_size
                    if parent.bad_tool and count == 1:
                        names.insert(0, 'not_permitted')
                    return AIMessage(content='', tool_calls=[{'name': n, 'args': {}, 'id': f'c{count}-{i}'} for i, n in enumerate(names)])
                return AIMessage(content='Finalizado')
        return Bound()


def request(intent='auto'):
    return SimpleNamespace(question='Ayuda a Profesora Sintética', intent=intent,
        normativeScope=NormativeContext(facultyId='FISI', academicPeriod='2026-II', asOf='2026-11-08', teacherType='unknown'),
        focusedSectionId=None, previousTurns=[{'role': 'user', 'text': 'Profesora Sintética'}],
        context=ConversationContext(focusedEntities=[EntityRef(kind='teacher', id='synthetic-teacher')]),
        proposal=SimpleNamespace(proposalId='synthetic-proposal', editVersion=2))


def execute(model, req=None, registry=None, env=None, runner=None, factory=None, privacy=Privacy):
    registry = registry or Registry()
    async def run():
        return await _run_graph_turn(req or request(), env or {}, factory or (lambda _: (model, 'fake') if model else (None, None)),
            registry=registry, privacy_builder=lambda _: privacy(),
            deterministic_runner=runner or (lambda *_: None))
    return asyncio.run(run()), registry


def test_compound_dependency_summary_and_ledger_only_options():
    model = FakeModel({'kind': 'plan', 'steps': [
        {'agent': 'entity', 'task': 'Resolver docente'},
        {'agent': 'scenario', 'task': 'Simular', 'dependsOn': [0]}]})
    response, registry = execute(model)
    assert registry.calls == [('entity', 'search_entities'), ('scenario', 'simulate')]
    scenario_input = json.loads(model.agent_inputs[-1])
    assert scenario_input['priorResults']['factIds'] == ['F1']
    assert scenario_input['priorResults']['resolvedEntities'][0]['id'] == 'DOCENTE_001'
    assert response.options[0].id == 'O1'
    assert response.options[0].label == 'Profesora Sintética'
    assert 'Profesora Sintética' in response.answer
    assert AssistantTurnResponseV2.model_validate(response.model_dump()) == response
    assert response.proposalId == 'synthetic-proposal'
    assert [step.agent for step in response.trace] == ['router', 'entity', 'scenario', 'guard', 'writer']


def test_independent_steps_share_wave():
    model = FakeModel({'kind': 'plan', 'steps': [
        {'agent': 'entity', 'task': 'Resolver'}, {'agent': 'diagnosis', 'task': 'Diagnosticar'}]})
    execute(model)
    assert model.max_active == 2


@pytest.mark.parametrize('provider,reason', [('disabled', 'disabled'), ('', 'not_configured')])
def test_provider_off_free_text(provider, reason):
    response, registry = execute(None, env={'SUM_LLM_PROVIDER': provider})
    assert response.source.fallbackReason == reason
    assert response.source.mode == 'autonomous-deterministic'
    assert 'proveedor' in response.answer
    assert response.followUps and not registry.calls


def test_structured_simulation_skips_router():
    model = FakeModel({'kind': 'unsupported'})
    def runner(ctx, action):
        assert action == 'simulate'
        ctx.ledger.options['O1'] = option()
    response, _ = execute(model, request('simulate'), runner=runner)
    assert model.routing == 0
    assert response.options[0].id == 'O1'


def test_unsupported_has_gap_and_no_tools():
    model = FakeModel({'kind': 'unsupported', 'unsupportedReason': 'Mover sección'})
    response, registry = execute(model)
    assert response.gaps == ['unsupported_operation: Mover sección']
    assert not registry.calls


@pytest.mark.parametrize('answer,refs', [
    ('Tiene 999 horas.', ['F1']),
    ('Tiene 60 minutos.', []),
    ('Tiene 60 minutos.', ['F999']),
    ('Consulta https://example.invalid.', ['F1']),
    ('No hay datos verificados en refs.', ['F1']),
])
def test_invalid_writer_prose_reverts_to_template(answer, refs):
    model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Resolver'}]},
        answer={'answer': answer, 'followUps': [], 'usedRefs': refs})
    response, _ = execute(model)
    assert response.source.fallbackReason == 'invalid_llm_output'
    assert response.answer != answer


def test_allowlist_rejection_recorded_loop_continues_and_caps():
    model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Resolver'}]}, bad_tool=True, endless=True)
    response, registry = execute(model)
    assert len(registry.calls) == 3
    assert registry.context.budget.tool_calls == 4
    assert any(r.result == {'error': 'not_allowed'} for r in registry.context.ledger.records)
    assert any(step.tool == 'rejected_tool' for step in response.trace)
    assert any(
        isinstance(message, ToolMessage) and message.status == 'error'
        for messages in model.messages for message in messages
    )


def test_deadline_stops_router():
    model = FakeModel({'kind': 'unsupported'}, delay=0.05)
    response, registry = execute(model, env={'SUM_ASSISTANT_DEADLINE_MS': '1'})
    assert response.source.fallbackReason == 'timeout'
    assert not registry.calls


def test_specialist_tool_cap_stops_remaining_calls_in_a_batch():
    model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Resolver'}]}, batch_size=6)
    response, registry = execute(model)
    assert len(registry.calls) == 4
    assert 'specialist_tool_limit: entity' in registry.context.ledger.gaps
    assert response.gaps == ['La consulta quedó incompleta. Se muestran los resultados que se pudieron verificar.']


def test_incomplete_diagnosis_uses_verified_template_and_reports_what_remains():
    model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'diagnosis', 'task': 'Diagnosticar'}]},
        endless=True, answer={'answer': 'Faltan docentes en la propuesta.', 'followUps': [], 'usedRefs': ['F1']})
    response, registry = execute(model)
    assert 'specialist_model_limit: diagnosis' in registry.context.ledger.gaps
    assert response.answer == 'Consulta completada con los datos verificados de la programación.'
    assert response.gaps == ['Quedó pendiente completar el diagnóstico de la programación.']
    assert all(step.agent != 'writer' for step in response.trace)


def test_every_provider_message_is_pseudonymized():
    model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Profesora Sintética'}]})
    response, _ = execute(model)
    for messages in model.messages:
        serialized = json.dumps([m.model_dump() if hasattr(m, 'model_dump') else m for m in messages])
        assert 'Profesora Sintética' not in serialized
        assert 'synthetic-teacher' not in serialized
    assert 'Profesora Sintética' in response.answer


def test_fuzzy_history_uses_privacy_gate_and_unknown_teacher_ids_are_omitted():
    class FuzzyPrivacy(Privacy):
        def pseudonymize_text(self, text):
            return super().pseudonymize_text(text).replace('Sintetca', 'DOCENTE_001')

        def sanitize(self, value):
            if isinstance(value, str):
                return Privacy.pseudonymize_text(self, value)
            return super().sanitize(value)

    req = request()
    req.previousTurns[0]['text'] = 'Prof. Sintetca'
    req.context.focusedEntities.append(EntityRef(kind='teacher', id='unmapped-teacher'))
    model = FakeModel({'kind': 'unsupported'})
    execute(model, req, privacy=FuzzyPrivacy)
    payload = json.loads(model.messages[0][1]['content'])
    assert payload['previousTurns'][0]['text'] == 'Prof. DOCENTE_001'
    assert payload['context']['focusedEntities'] == [{'kind': 'teacher', 'id': 'DOCENTE_001'}]


def test_model_budget_is_shared_and_preserves_writer_call():
    model = FakeModel({'kind': 'plan', 'steps': [
        {'agent': 'diagnosis', 'task': 'Diagnosticar'},
        {'agent': 'entity', 'task': 'Resolver'},
        {'agent': 'scenario', 'task': 'Simular', 'dependsOn': [0, 1]},
    ]}, endless=True)
    response, registry = execute(model)
    assert registry.context.budget.model_calls == 11
    assert len(model.agent_inputs) == 9
    assert model.max_active == 2
    assert response.trace[-1].agent == 'writer'


def test_role_specific_model_overrides_are_copied_and_writer_is_built_once():
    model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Resolver'}]})
    calls = []

    def factory(env):
        calls.append(env['SUM_LLM_MODEL'])
        env['SUM_LLM_MODEL'] = 'local mutation'
        return model, 'fake'

    env = {
        'SUM_LLM_MODEL': 'default',
        'SUM_LLM_MODEL_ROUTER': 'route-model',
        'SUM_LLM_MODEL_AGENT': 'specialist-model',
        'SUM_LLM_MODEL_WRITER': 'writer-model',
    }
    execute(model, env=env, factory=factory)
    assert calls == ['route-model', 'specialist-model', 'writer-model']
    assert env['SUM_LLM_MODEL'] == 'default'


def test_partial_specialist_results_go_through_authorization_guard():
    class LoadRegistry(Registry):
        def invoke(self, ctx, agent, name, args):
            result = super().invoke(ctx, agent, name, args)
            if name == 'simulate':
                data = ctx.ledger.options['O1'].model_dump()
                data['patches'] = [{
                    'kind': 'increase_teacher_load',
                    'adjustments': [{
                        'teacherId': 'synthetic-teacher',
                        'previousMaxWeeklyMinutes': 60,
                        'nextMaxWeeklyMinutes': 120,
                    }],
                }]
                ctx.ledger.options['O1'] = ScenarioOption.model_validate(data)
            if name == 'get_load_cap':
                assert args == {'teacher_type': 'unknown'}
            return result

    model = FakeModel({'kind': 'plan', 'steps': [{'agent': 'scenario', 'task': 'Simular'}]},
        fail_agent='simulate')
    response, registry = execute(model, registry=LoadRegistry())
    assert response.source.fallbackReason == 'upstream_error'
    assert response.options[0].requiresAuthorization
    assert response.options[0].patches[0].adjustments[0].teacherId == 'synthetic-teacher'
    assert registry.calls[-1] == ('guard', 'get_load_cap')
    assert [(step.agent, step.tool) for step in response.trace][-2:] == [
        ('guard', 'check_authorization'), ('guard', 'get_load_cap'),
    ]


def test_clarification_uses_entity_tools_and_rehydrates_candidates():
    class ClarifyingRegistry(Registry):
        def invoke(self, ctx, agent, name, args):
            ctx.ledger.clarification = Clarification(question='¿Cuál DOCENTE_001?', candidates=[
                {'kind': 'teacher', 'id': 'synthetic-teacher', 'label': 'DOCENTE_001'},
                {'kind': 'teacher', 'id': 'other-teacher', 'label': 'Otra docente'},
            ])
            return super().invoke(ctx, agent, name, args)

    model = FakeModel({'kind': 'clarify', 'mentions': [{'type': 'teacher', 'text': 'DOCENTE_001'}]})
    response, registry = execute(model, registry=ClarifyingRegistry())
    assert registry.calls == [('entity', 'search_entities')]
    assert response.clarification.candidates[0].label == 'Profesora Sintética'
    assert response.clarification.candidates[0].id == 'synthetic-teacher'


def test_invalid_or_rate_limited_router_stops_before_tools():
    class RateLimited(Exception):
        status_code = 429

    for result, reason in [
        ({'kind': 'plan'}, 'invalid_llm_output'),
        (RateLimited(), 'rate_limited'),
    ]:
        model = FakeModel(result)
        response, registry = execute(model)
        assert response.source.fallbackReason == reason
        assert model.routing == 1
        assert not registry.calls


def test_route_constraints_override_the_same_teacher_and_keep_unrelated_constraints():
    req = request()
    req.context = ConversationContext(activeConstraints=[
        {'kind': 'avoid_saturday'},
        {'kind': 'target_teacher_minutes', 'subject': 'synthetic-teacher', 'value': 60},
    ])
    model = FakeModel({
        'kind': 'plan',
        'steps': [{'agent': 'scenario', 'task': 'Simular'}],
        'constraints': [{'kind': 'target_teacher_minutes', 'subject': 'DOCENTE_001', 'value': 120}],
    })
    response, _ = execute(model, req)
    constraints = json.loads(model.agent_inputs[0])['constraints']
    assert constraints == [
        {'kind': 'avoid_saturday', 'subject': None, 'value': None},
        {'kind': 'target_teacher_minutes', 'subject': 'DOCENTE_001', 'value': 120},
    ]
    assert [constraint.value for constraint in response.context.activeConstraints] == [None, 120]


def test_feature_flag_entry_point_wires_disabled_structured_action():
    from assistant_agent import AssistantTurnRequest, run_assistant_turn

    req = AssistantTurnRequest(
        question='Diagnosticar la programación', intent='diagnose',
        normativeScope=request().normativeScope,
    )

    def disabled_factory(_):
        pytest.fail('A disabled provider should never be initialized')

    response = asyncio.run(run_assistant_turn(req, {
        'SUM_ASSISTANT_GRAPH': '1', 'SUM_LLM_PROVIDER': 'disabled',
    }, model_factory=disabled_factory))
    assert isinstance(response, AssistantTurnResponseV2)
    assert response.source.mode == 'autonomous-deterministic'
    assert any('No hay propuesta activa' in gap for gap in response.gaps)


def test_writer_allows_hour_conversions_and_impact_deltas_only():
    from assistant.writer import _allowed_numbers
    impact = {'impact': {'currentScheduledSessions': 1, 'projectedScheduledSessions': 4,
                         'currentCompleteSections': 0, 'projectedCompleteSections': 2}}
    allowed = _allowed_numbers('{"maxWeeklyMinutes":960,"x":90,"y":45}', [impact])
    assert {'960', '16', '1,5', '1.5', '3', '2'} <= allowed
    assert '0,75' not in allowed and '17' not in allowed


def test_writer_prose_allows_colons_but_not_uri_schemes():
    from assistant.writer import _FORBIDDEN_PROSE_RE
    assert not _FORBIDDEN_PROSE_RE.search('Se consideran las siguientes opciones: turno tarde y dividir CS701.')
    for bad in ('ver https://x.test', 'javascript:alert(1)', 'data:text/html', '[a](b)', '<b>', 'www.x.test'):
        assert _FORBIDDEN_PROSE_RE.search(bad), bad


def test_writer_article_before_alias_is_dropped():
    from assistant.writer import _ARTICLE_ALIAS_RE
    assert _ARTICLE_ALIAS_RE.sub('', 'El DOCENTE_001 tiene carga; la DOCENTE_002 no.') == 'DOCENTE_001 tiene carga; DOCENTE_002 no.'


def test_engine_picks_grounded_followups_and_suppresses_them_during_options_and_clarification():
    model_with_opts = FakeModel(
        {'kind': 'plan', 'steps': [{'agent': 'scenario', 'task': 'Simular'}]},
        answer={'answer': 'Simulación lista.', 'followUps': ['Mueve la sección al martes'], 'usedRefs': ['F1']},
    )
    res_opts, _ = execute(model_with_opts)
    assert res_opts.options and res_opts.followUps == []

    model_entity = FakeModel(
        {'kind': 'plan', 'steps': [{'agent': 'entity', 'task': 'Consultar docente'}]},
        answer={'answer': 'DOCENTE_001 tiene 60 minutos.', 'followUps': ['Inventado'], 'usedRefs': ['F1']},
    )
    res_entity, _ = execute(model_entity)
    assert len(res_entity.followUps) == 2
    assert 'Profesora Sintética' in res_entity.followUps[0]
    assert 'Inventado' not in res_entity.followUps

    class NormRegistry(Registry):
        def invoke(self, ctx, agent, name, args):
            ctx.ledger.normativeStatus = 'supported'
            return super().invoke(ctx, agent, name, {'teacher_type': 'ordinario'})

    model_norm = FakeModel(
        {'kind': 'plan', 'steps': [{'agent': 'normative', 'task': 'Tope ordinario'}]},
        answer={'answer': 'Tiene 999 horas.', 'followUps': [], 'usedRefs': ['F1']},
    )
    res_norm, _ = execute(model_norm, registry=NormRegistry())
    assert res_norm.source.fallbackReason == 'invalid_llm_output'
    assert len(res_norm.followUps) == 2
    contracted = res_norm.followUps[0]
    assert isinstance(contracted, ActionChip) and 'contratado' in contracted.label.lower()
    assert contracted.action.kind == 'load_cap' and contracted.action.teacherType == 'contratado'

    class ClarifyingReg(Registry):
        def invoke(self, ctx, agent, name, args):
            ctx.ledger.clarification = Clarification(question='¿Cuál?', candidates=[
                {'kind': 'teacher', 'id': 'synthetic-teacher', 'label': 'DOCENTE_001'},
                {'kind': 'teacher', 'id': 'other-teacher', 'label': 'Otra'},
            ])
            return super().invoke(ctx, agent, name, args)

    res_clar, _ = execute(FakeModel({'kind': 'clarify', 'mentions': [{'type': 'teacher', 'text': 'DOCENTE_001'}]}), registry=ClarifyingReg())
    assert res_clar.clarification is not None and res_clar.followUps == []
