"""Routed assistant turn with a shared ledger and bounded specialist waves."""
from dataclasses import dataclass
import importlib
import inspect
import math
import os
import time
from typing import Annotated, Any, Callable, TypedDict

from langchain_core.exceptions import OutputParserException
from langgraph.graph import END, START, StateGraph
from langgraph.types import Send
from langsmith import tracing_context

from assistant.assemble import assemble, merged_constraints
from assistant.contracts import (
    ActionChip, AssistantTurnResponseV2, Budget, FollowUp, FollowUpAction, RoutePlan, RouteStep,
    SimulateAction, TraceStepV2, TurnContext,
)
from assistant.followups import _load_cap_answer, run_follow_up_action
from assistant.guard import guard
from assistant.review import review_answer, review_resolution_answer
from assistant.router import dump, model_entities, route
from assistant.staffing import staffing_answer
from assistant.tools.scenario import TEACHER_LOAD_AMOUNT_QUESTION
from assistant.writer import (
    ANSWER_VERIFICATION_FAILED, AnswerVerificationError, schedule_simulation_answer, template, write,
)

class TurnState(TypedDict, total=False):
    ctx: TurnContext
    action: FollowUpAction | None
    factory: Any
    registry: Any
    deterministic_runner: Any
    plan: RoutePlan
    steps: list[RouteStep]
    completed: list[int]
    wave: list[int]
    errors: Annotated[dict[int, str], lambda left, right: left | right]
    agent_model: Any
    structured_action: bool
    answer: str
    follow_ups: list[FollowUp]
    source: dict
    outcome: str


def failure_reason(exc):
    if isinstance(exc, TimeoutError):
        return 'timeout'
    response = getattr(exc, 'response', None)
    detail = response if isinstance(response, dict) else {}
    error_code = detail.get('Error', {}).get('Code')
    status = detail.get('ResponseMetadata', {}).get('HTTPStatusCode')
    if (429 in (getattr(exc, 'status_code', None), getattr(response, 'status_code', None), status)
            or error_code in {'ThrottlingException', 'TooManyRequestsException'}):
        return 'rate_limited'
    if isinstance(exc, (ValueError, OutputParserException)):
        return 'invalid_llm_output'
    return 'upstream_error'


def role_model(state, role):
    env = state['ctx'].env
    configured = dict(env)
    override = env.get('SUM_LLM_MODEL_' + role.upper())
    if override:
        configured['SUM_LLM_MODEL'] = override
    return state['factory'](configured)


def _trace(ctx, agent, tool, label):
    ctx.cache.setdefault('trace', []).append(
        (len(ctx.ledger.records), TraceStepV2(agent=agent, tool=tool, label=label)),
    )


async def _route_or_run(state):
    ctx = state['ctx']
    source = {'mode': 'autonomous-deterministic', 'providerLabel': None}
    result = {'source': source}
    disabled = _llm_disabled(ctx)
    try:
        action = state.get('action')
        if action is not None:
            result['structured_action'] = True
            answer = run_follow_up_action(ctx, state['registry'], action)
            if answer is not None:
                result['answer'] = answer
            return result

        if ctx.intent in {'diagnose', 'simulate'}:
            if ctx.budget.expired():
                raise TimeoutError('turn deadline')
            state['deterministic_runner'](ctx, ctx.intent)
            if ctx.budget.expired():
                raise TimeoutError('turn deadline')
            return result

        model, label = (None, None) if disabled else role_model(state, 'router')
        if model is None:
            source['fallbackReason'] = 'disabled' if disabled else 'not_configured'
            result.update(
                answer='Las solicitudes de texto libre requieren un proveedor de lenguaje configurado. Puedes usar las acciones estructuradas para diagnosticar o simular.',
                follow_ups=[
                    'Diagnosticar programación',
                    ActionChip(label='Simular alternativas', action=SimulateAction()),
                ],
            )
            return result

        _trace(ctx, 'router', 'route', 'Clasificar solicitud')
        plan = await route(ctx, model, state['registry'])
        result['plan'] = plan
        source.update(mode='llm-assisted', providerLabel=label)
        if plan.kind in {'unsupported', 'out_of_scope'}:
            gap, answer = {
                'unsupported': ('unsupported_operation', 'Esta solicitud no está disponible entre las operaciones actuales.'),
                'out_of_scope': ('out_of_scope', 'Esta solicitud está fuera del ámbito de programación académica.'),
            }[plan.kind]
            reason = ctx.privacy.pseudonymize_text(plan.unsupportedReason or 'Operación no identificada')
            ctx.ledger.gaps.append(f'{gap}: {reason}')
            result['answer'] = answer
            return result

        ctx.cache['constraints'] = dump(merged_constraints(ctx, plan))
        agent_model, _ = role_model(state, 'agent')
        if agent_model is None:
            source['fallbackReason'] = 'not_configured'
            return result
        steps = plan.steps
        if plan.kind == 'clarify' and not steps:
            mentions = ', '.join(mention.text for mention in plan.mentions)
            steps = [RouteStep(agent='entity', task=f'Aclara las entidades mencionadas. {mentions}'[:300])]
        result.update(steps=steps, agent_model=agent_model)
    except Exception as exc:
        source['fallbackReason'] = failure_reason(exc)
    return result


def _dispatch(state):
    ctx = state['ctx']
    completed = state.get('completed', [])
    ready = [
        index for index, step in enumerate(state.get('steps', []))
        if index not in completed and all(dep in completed for dep in step.dependsOn)
    ][:2]
    if ctx.budget.expired():
        ready = []
    return {'completed': [*completed, *ready], 'wave': ready}


def _send_wave(state):
    if not state['wave']:
        return 'guard'
    ctx = state['ctx']
    prior = {
        'factIds': list(ctx.ledger.facts),
        'resolvedEntities': model_entities(ctx, ctx.ledger.focusedEntities),
        'optionIds': list(ctx.ledger.options),
    }
    if ctx.incomingContext is not None:
        prior['conversationEntities'] = model_entities(ctx, ctx.incomingContext.focusedEntities)
    return [Send('specialist', {
        'ctx': ctx,
        'model': state['agent_model'],
        'registry': state['registry'],
        'step': state['steps'][index],
        'index': index,
        'prior': prior,
    }) for index in state['wave']]


async def _specialist(state):
    step = state['step']
    module = importlib.import_module('assistant.agents.' + step.agent)
    try:
        await module.run(state['ctx'], state['model'], state['registry'], step.task, state['prior'])
    except Exception as exc:
        return {'errors': {state['index']: failure_reason(exc)}}
    return {}


async def _guard(state):
    if 'answer' in state:
        return {}
    ctx = state['ctx']
    source = dict(state['source'])
    for _, reason in sorted(state.get('errors', {}).items()):
        source.setdefault('fallbackReason', reason)
    _trace(ctx, 'guard', 'check_authorization', 'Revisar autorizaciones')
    try:
        guard(ctx, state['registry'], state.get('plan'))
    except Exception as exc:
        source.setdefault('fallbackReason', failure_reason(exc))
    if ctx.budget.expired():
        source['fallbackReason'] = 'timeout'
    return {'source': source}


_DIAGNOSIS_LIMIT_GAPS = frozenset({'specialist_model_limit: diagnosis', 'specialist_tool_limit: diagnosis'})


@dataclass(frozen=True)
class TurnOutcome:
    name: str
    matches: Callable[[TurnState, TurnContext], bool]
    produce: Callable[[TurnState, TurnContext], Any]


def _llm_disabled(ctx: TurnContext) -> bool:
    return ctx.env.get('SUM_LLM_PROVIDER', '').strip().lower() == 'disabled'


def _ok_records(ctx: TurnContext) -> dict[str, Any]:
    return {record.tool: record for record in ctx.ledger.records
            if isinstance(record.result, dict) and 'error' not in record.result}


def _single_step_agent(state: TurnState) -> str | None:
    steps = state.get('steps', [])
    return steps[0].agent if len(steps) == 1 else None


def _step_record(state: TurnState, ctx: TurnContext, agent: str, tool: str, check):
    if ctx.ledger.clarification is not None or _single_step_agent(state) != agent:
        return None
    record = _ok_records(ctx).get(tool)
    return record if record is not None and check(record) else None


def _produce_template(_state: TurnState, ctx: TurnContext) -> dict[str, Any]:
    return {'answer': template(ctx)}


def _produce_staffing(_state: TurnState, ctx: TurnContext) -> dict[str, Any]:
    records = _ok_records(ctx)
    record = records['find_eligible_teachers']
    course = records.get('get_course')
    course_result = course.result if course and course.result.get('courseId') == record.result.get('courseId') else None
    return {'answer': staffing_answer(record.result, record.args.get('exclude_assigned', False), course_result)}


async def _produce_llm_writer(state: TurnState, ctx: TurnContext) -> dict[str, Any]:
    source = dict(state['source'])
    try:
        model, label = role_model(state, 'writer')
        if model is not None:
            _trace(ctx, 'writer', 'write_answer', 'Redactar resultados verificados')
            answer, follow_ups = await write(ctx, model)
            source.update(mode='llm-assisted', providerLabel=label)
            return {'answer': answer, 'follow_ups': follow_ups, 'source': source}
        source['fallbackReason'] = 'not_configured'
    except Exception as exc:
        if isinstance(exc, AnswerVerificationError):
            ctx.ledger.gaps.append(f'{ANSWER_VERIFICATION_FAILED}: {exc}')
        source['fallbackReason'] = failure_reason(exc)
    return {'answer': template(ctx), 'source': source}


OUTCOME_STRATEGIES: tuple[TurnOutcome, ...] = (
    TurnOutcome('preset_answer',
        lambda s, _c: 'answer' in s,
        lambda _s, _c: {}),
    TurnOutcome('teacher_load_amount',
        lambda _s, c: bool(c.cache.get('teacher_load_amount_needed')),
        lambda _s, _c: {'answer': TEACHER_LOAD_AMOUNT_QUESTION}),
    TurnOutcome('resolve_review_action',
        lambda s, c: bool(s.get('structured_action') and getattr(s.get('action'), 'kind', None) == 'resolve_review'
                          and 'simulate_review_resolution' in _ok_records(c)),
        lambda _s, c: {'answer': review_resolution_answer(c, _ok_records(c)['simulate_review_resolution'].result)}),
    TurnOutcome('fallback',
        lambda s, _c: 'fallbackReason' in s['source'],
        _produce_template),
    TurnOutcome('structured_action',
        lambda s, _c: bool(s.get('structured_action')),
        _produce_template),
    TurnOutcome('diagnosis_limit',
        lambda s, c: _single_step_agent(s) == 'diagnosis' and bool(_DIAGNOSIS_LIMIT_GAPS & set(c.ledger.gaps)),
        _produce_template),
    TurnOutcome('review_resolution',
        lambda s, c: _step_record(s, c, 'scenario', 'simulate_review_resolution',
                                  lambda r: 'optionId' in r.result or 'status' in r.result) is not None,
        lambda _s, c: {'answer': review_resolution_answer(c, _ok_records(c)['simulate_review_resolution'].result)}),
    TurnOutcome('review_observations',
        lambda s, c: not c.ledger.options and _step_record(
            s, c, 'diagnosis', 'list_review_observations', lambda r: 'round' in r.result) is not None,
        lambda _s, c: {'answer': review_answer(_ok_records(c)['list_review_observations'].result)}),
    TurnOutcome('staffing',
        lambda s, c: _step_record(s, c, 'entity', 'find_eligible_teachers', lambda r: 'found' in r.result) is not None,
        _produce_staffing),
    TurnOutcome('load_cap',
        lambda s, c: not c.ledger.options and 'query_regulations' not in _ok_records(c)
                     and _step_record(s, c, 'normative', 'get_load_cap', lambda r: 'status' in r.result) is not None,
        lambda _s, c: {'answer': _load_cap_answer(c, _ok_records(c)['get_load_cap'].result)}),
    TurnOutcome('schedule_simulation',
        lambda _s, c: (c.ledger.audit is None and c.ledger.clarification is None
                       and schedule_simulation_answer(c) is not None),
        lambda _s, c: {'answer': schedule_simulation_answer(c)}),
    TurnOutcome('llm_disabled',
        lambda _s, c: _llm_disabled(c),
        _produce_template),
    TurnOutcome('deterministic_intent',
        lambda _s, c: c.intent in {'diagnose', 'simulate'},
        _produce_template),
    TurnOutcome('llm_writer',
        lambda _s, _c: True,
        _produce_llm_writer),
)


def select_outcome(state: TurnState, ctx: TurnContext) -> TurnOutcome:
    return next(strategy for strategy in OUTCOME_STRATEGIES if strategy.matches(state, ctx))


async def _writer(state):
    ctx = state['ctx']
    outcome = select_outcome(state, ctx)
    ctx.cache['outcome'] = outcome.name
    produced = outcome.produce(state, ctx)
    result = await produced if inspect.isawaitable(produced) else produced
    return {**result, 'outcome': outcome.name}


def _build_graph():
    graph = StateGraph(TurnState)
    graph.add_node('route_or_run', _route_or_run)
    graph.add_node('dispatch', _dispatch)
    graph.add_node('specialist', _specialist)
    graph.add_node('guard', _guard)
    graph.add_node('writer', _writer)
    graph.add_edge(START, 'route_or_run')
    graph.add_edge('route_or_run', 'dispatch')
    graph.add_conditional_edges('dispatch', _send_wave, ['specialist', 'guard'])
    graph.add_edge('specialist', 'dispatch')
    graph.add_edge('guard', 'writer')
    graph.add_edge('writer', END)
    return graph.compile()


_TURN_GRAPH = _build_graph()


async def _run_graph_turn(request, env=None, model_factory=None, *, registry=None,
                          privacy_builder=None, deterministic_runner=None):
    environ = dict(os.environ if env is None else env)
    if registry is None:
        registry = importlib.import_module('assistant.registry')
    if privacy_builder is None:
        from assistant.privacy import build_privacy_gate
        redact_health = environ.get('SUM_ASSISTANT_REDACT_HEALTH', '1') != '0'
        privacy = build_privacy_gate(request.proposal, redact_health=redact_health)
    else:
        privacy = privacy_builder(request.proposal)
    if model_factory is None:
        from rag_models import create_chat_model
        model_factory = create_chat_model
    if deterministic_runner is None and request.intent in {'diagnose', 'simulate'}:
        deterministic_runner = importlib.import_module('assistant.deterministic').run_structured_action

    try:
        deadline_ms = float(environ.get('SUM_ASSISTANT_DEADLINE_MS', '20000'))
        if not math.isfinite(deadline_ms):
            raise ValueError('Non-finite deadline')
    except ValueError:
        deadline_ms = 20000
    budget = Budget(deadline_monotonic=time.monotonic() + max(1, deadline_ms) / 1000, max_model_calls=12, max_tool_calls=14)
    ctx = TurnContext(
        question=request.question, intent=request.intent, normativeScope=request.normativeScope,
        focusedSectionId=request.focusedSectionId, previousTurns=dump(request.previousTurns),
        incomingContext=request.context, proposal=request.proposal,
        privacy=privacy, budget=budget, env=environ,
    )
    with tracing_context(enabled=False):
        state = await _TURN_GRAPH.ainvoke({
            'ctx': ctx, 'action': getattr(request, 'action', None), 'factory': model_factory, 'registry': registry,
            'deterministic_runner': deterministic_runner,
        })
    return assemble(ctx, request, state['answer'], state.get('follow_ups', []), state['source'], state.get('plan'), registry)


async def run_graph_turn(request, env=None, model_factory=None) -> AssistantTurnResponseV2:
    return await _run_graph_turn(request, env, model_factory)
