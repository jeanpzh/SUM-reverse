"""Validate the synthetic task set or compare the routed and legacy assistants."""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import re
import sys
import tempfile
import time
import unicodedata
from pathlib import Path
from typing import Literal, get_args

from pydantic import Field, ValidationError

EVAL_DIR = Path(__file__).resolve().parent
ENGINE_DIR = EVAL_DIR.parent
sys.path.insert(0, str(ENGINE_DIR))

from assistant.contracts import AgentName, ConversationContext, Strict
from assistant_agent import AssistantTurnRequest
from models import ReferenceTeacherInput, ReviewContextInput
from test_assistant_agent import _sample_partial_proposal, _scope

ToolName = Literal[
    'get_schedule_summary', 'list_pending', 'explain_pending', 'get_bottlenecks',
    'list_review_observations', 'search_entities', 'get_teacher', 'get_course',
    'find_eligible_teachers', 'get_room_usage', 'list_operators', 'suggest_options',
    'suggest_teacher_enablement', 'simulate', 'simulate_review_resolution', 'clarify_teacher_load_amount', 'compare',
    'query_regulations', 'get_load_cap', 'audit_proposal_normative',
]
LEGACY_TOOL_EQUIVALENTS = {
    'get_schedule_summary': 'inspect_schedule',
    'list_pending': 'inspect_schedule',
    'explain_pending': 'inspect_schedule',
    'get_bottlenecks': 'inspect_schedule',
    'list_review_observations': 'inspect_schedule',
    'search_entities': 'inspect_entity',
    'get_teacher': 'inspect_entity',
    'get_course': 'inspect_entity',
    'find_eligible_teachers': 'inspect_entity',
    'get_room_usage': 'inspect_entity',
    'get_load_cap': 'query_regulations',
    'audit_proposal_normative': 'query_regulations',
}
NUMBER = re.compile(r'(?<![\w-])\d+(?:[.,]\d+)?(?![\w-])')
URL = re.compile(r'https?://[^\s<>)\]]+')
CITATION_REF = re.compile(r'\[([A-Za-z][\w.-]*[._-][\w.-]+)\]')
WRITER_PROMPT = 'Redacta una respuesta ultra concisa en español'
SYNTHETIC_FIXTURE = 'test_assistant_agent._sample_partial_proposal'


class Expected(Strict):
    kind: Literal['plan', 'clarify', 'unsupported', 'out_of_scope']
    agents: list[AgentName] = Field(max_length=3)
    mustCallTools: list[ToolName]
    patchKinds: list[Literal[
        'increase_teacher_load', 'enable_planning_window',
        'change_delivery_mode', 'incorporate_reference_resource', 'enable_teacher_course',
    ]]
    outcome: Literal['option', 'clarification', 'unsupported', 'answer']
    requireCitations: bool = False


class Task(Strict):
    id: str = Field(pattern=r'^assistant-[0-9]{2}$')
    question: str = Field(min_length=1, max_length=1000)
    intent: Literal['auto', 'diagnose', 'simulate']
    context: ConversationContext | None = None
    reviewContext: ReviewContextInput | None = None
    expected: Expected


def synthetic_proposal():
    proposal = _sample_partial_proposal()
    proposal.referenceTeachers.append(
        ReferenceTeacherInput(id='T-REF-02', name='Elena Mendoza', courseIds=['CS701'])
    )
    return proposal


def make_request(task: Task, proposal):
    copy = proposal.model_copy(deep=True)
    if task.reviewContext is not None:
        copy.reviewContext = task.reviewContext.model_copy(deep=True)
    return AssistantTurnRequest(
        question=task.question,
        intent=task.intent,
        normativeScope=_scope(),
        proposal=copy,
        context=task.context,
    )


def load_tasks(proposal):
    entity_ids = {
        'teacher': {t.id for t in [*proposal.teachers, *proposal.referenceTeachers]},
        'course': {c.courseId for c in proposal.courses},
        'section': {s.id for s in proposal.sections},
        'room': {r.id for r in [*proposal.rooms, *proposal.referenceRooms]},
    }
    if (proposal.proposalId != 'prop-synth-1' or proposal.editVersion != 2
            or not all(entity_ids.values()) or not proposal.pending
            or not all(t.qualificationSource == 'synthetic' for t in proposal.teachers)):
        raise ValueError('The synthetic fixture identity or minimum coverage changed')

    tasks = []
    ids = set()
    for line_no, line in enumerate((EVAL_DIR / 'assistant_tasks.jsonl').read_text(encoding='utf-8').splitlines(), 1):
        try:
            task = Task.model_validate_json(line, strict=True)
            if task.id in ids:
                raise ValueError(f'duplicate task {task.id}')
            if not task.question.strip() or task.question != task.question.strip():
                raise ValueError('question must be trimmed and nonblank')
            expected = task.expected
            for values in (expected.agents, expected.mustCallTools, expected.patchKinds):
                if len(set(values)) != len(values):
                    raise ValueError('expected lists must be unique')
            allowed_outcomes = {
                'plan': {'answer', 'option'}, 'clarify': {'clarification'},
                'unsupported': {'unsupported'}, 'out_of_scope': {'answer'},
            }
            if expected.outcome not in allowed_outcomes[expected.kind]:
                raise ValueError('expected kind and outcome disagree')
            if expected.patchKinds and expected.outcome != 'option':
                raise ValueError('patch kinds require an option outcome')
            if expected.kind in {'unsupported', 'out_of_scope'} and (expected.agents or expected.mustCallTools):
                raise ValueError('rejected routes cannot expect specialist agents or tools')
            if task.context:
                for entity in task.context.focusedEntities:
                    if entity.id not in entity_ids[entity.kind]:
                        raise ValueError(f'focused entity is absent from fixture: {entity.kind}/{entity.id}')
            if task.reviewContext:
                for obs in task.reviewContext.observations:
                    if obs.teacherId not in entity_ids['teacher']:
                        raise ValueError(f'review observation teacher is absent from fixture: {obs.teacherId}')
                for teacher_id in task.reviewContext.conformingTeacherIds:
                    if teacher_id not in entity_ids['teacher']:
                        raise ValueError(f'conforming teacher is absent from fixture: {teacher_id}')
            make_request(task, proposal)
        except ValueError as exc:
            raise ValueError(f'assistant_tasks.jsonl:{line_no}: {exc}') from exc
        ids.add(task.id)
        tasks.append(task)
    if not 40 <= len(tasks) <= 80:
        raise ValueError(f'Expected 40–80 tasks, found {len(tasks)}')
    return tasks


def observe(response):
    if response.get('clarification'):
        kind = 'clarify'
    elif any(gap.startswith('unsupported_operation') for gap in response['gaps']):
        kind = 'unsupported'
    elif any(gap.startswith('out_of_scope') for gap in response['gaps']):
        kind = 'out_of_scope'
    else:
        kind = 'plan'
    agents = {step.get('agent') for step in response['trace']} & set(get_args(AgentName))
    tools = {step['tool'] for step in response['trace']}
    patch_sets = [{patch['kind'] for patch in option['patches']} for option in response['options']]
    return kind, agents, tools, patch_sets


def outcome_success(expected, response, observed, *, legacy):
    kind, _, _, patch_sets = observed
    if expected.kind != kind:
        return False
    if expected.outcome == 'option':
        return any(
            option.get('impact') and set(expected.patchKinds) <= patches
            for option, patches in zip(response['options'], patch_sets)
        )
    if expected.outcome == 'clarification':
        return len(response['clarification']['candidates']) >= 2 and not patch_sets
    if expected.outcome == 'unsupported':
        return bool(response['answer'].strip()) and not patch_sets
    evidence_tools = {LEGACY_TOOL_EQUIVALENTS.get(t, t) if legacy else t for t in expected.mustCallTools}
    successful_tools = {
        step['tool'] for step in response['trace'] if step['label'] != 'Herramienta rechazada'
    }
    return (
        bool(response['answer'].strip()) and not patch_sets
        and (not evidence_tools or bool(evidence_tools & successful_tools))
    )


def folded(text):
    return ''.join(
        char for char in unicodedata.normalize('NFKD', text.casefold())
        if not unicodedata.combining(char)
    )


def numbers(value):
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return {part.replace(',', '.') for part in NUMBER.findall(text)}


def writer_references(messages):
    for batch in messages:
        if not batch or not str(batch[0]['content']).startswith(WRITER_PROMPT):
            continue
        for message in batch[1:]:
            content = message['content']
            if isinstance(content, str):
                try:
                    payload = json.loads(content)
                except json.JSONDecodeError:
                    continue
                if isinstance(payload, dict) and isinstance(payload.get('refs'), dict):
                    return payload['refs']
    return {}


def tool_evidence(messages):
    collected = []
    for batch in messages:
        for message in batch:
            if message.get('type') == 'tool' and isinstance(message.get('content'), str):
                collected.append(message['content'])
    return collected


def invariant_violations(task, response, messages, teacher_names, allowed_citations):
    violations = []
    tools = {step['tool'] for step in response['trace'] if step['label'] != 'Herramienta rechazada'}
    if any(not option.get('impact') for option in response['options']):
        violations.append('option_without_impact')
    if response['options'] and not {'simulate', 'suggest_options', 'simulate_review_resolution'} & tools:
        violations.append('option_without_simulate_trace')
    if task.intent == 'auto' and not messages:
        violations.append('missing_provider_traffic')
    traffic = folded(json.dumps(messages, ensure_ascii=False, default=str))
    if any(re.search(rf'(?<!\w){re.escape(name)}(?!\w)', traffic) for name in teacher_names):
        violations.append('raw_fixture_teacher_name')

    prose = ' '.join([response['answer'], *(f if isinstance(f, str) else f['label'] for f in response['followUps'])])
    citations = {citation['id']: citation for citation in response['citations']}
    if any(allowed_citations.get(key) != citation for key, citation in citations.items()):
        violations.append('citation_outside_allowlist')
    if (any(match.rstrip('.,;') not in {c['url'] for c in citations.values()} for match in URL.findall(prose))
            or set(CITATION_REF.findall(prose)) - citations.keys()):
        violations.append('citation_missing_from_response')
    if task.expected.requireCitations and not citations:
        violations.append('missing_required_citation')

    evidence = [
        writer_references(messages), tool_evidence(messages), response['trace'], response['options'],
        response['bottlenecks'], response.get('clarification'), response['citations'], task.question,
    ]
    if numbers(prose) - numbers(evidence):
        violations.append('untraceable_number')
    return violations


def percentile(samples, fraction):
    return round(sorted(samples)[math.ceil(len(samples) * fraction) - 1], 2)


def make_recorder(messages, create_chat_model):
    from langchain_core.callbacks import BaseCallbackHandler

    class MessageRecorder(BaseCallbackHandler):
        raise_error = True

        def on_chat_model_start(self, serialized, batches, **kwargs):
            messages.extend([
                [message.model_dump(mode='json') for message in batch] for batch in batches
            ])

    recorder = MessageRecorder()

    def model_factory(env):
        model, label = create_chat_model(env)
        if model is not None:
            # Keep the concrete chat model so structured output and bind_tools
            # still use the provider's native adapters and inherit the callback.
            model = model.model_copy(update={'callbacks': [recorder]})
        return model, label

    return model_factory


async def timed_turn(turn):
    started = time.monotonic()
    try:
        response = (await turn).model_dump(mode='json')
        error = None
    except Exception as exc:
        response = {
            'answer': '', 'trace': [], 'options': [], 'bottlenecks': [],
            'citations': [], 'gaps': [], 'followUps': [], 'source': {},
        }
        error = type(exc).__name__
    return response, error, (time.monotonic() - started) * 1000


async def evaluate(tasks, proposal, env, deadline_ms):
    from assistant.graph import run_graph_turn
    from assistant_agent import run_assistant_turn
    from normative import NormativeCitation
    from rag_models import create_chat_model
    from rag_sources import load_corpus

    chunks = load_corpus({'SUM_RAG_SOURCE': 'local'})['chunks']
    allowed_citations = {
        chunk['id']: {key: chunk[key] for key in NormativeCitation.model_fields}
        for chunk in chunks
    }
    teacher_names = {
        folded(fragment)
        for teacher in [*proposal.teachers, *proposal.referenceTeachers]
        for fragment in [teacher.name, *teacher.name.split()]
        if len(fragment) >= 3
    }
    legacy_env = {key: value for key, value in env.items() if key != 'SUM_ASSISTANT_GRAPH'}
    legacy_env['SUM_LLM_PROVIDER'] = 'disabled'
    results = []
    for task in tasks:
        messages = []
        graph, graph_error, graph_ms = await timed_turn(
            run_graph_turn(make_request(task, proposal), env, make_recorder(messages, create_chat_model))
        )
        observed = observe(graph)
        kind, agents, tools, patch_sets = observed
        expected = task.expected
        violations = invariant_violations(task, graph, messages, teacher_names, allowed_citations)
        if graph_error:
            violations.append('turn_error')
        provider_calls = len(messages)
        messages.clear()

        legacy, legacy_error, legacy_ms = await timed_turn(
            run_assistant_turn(make_request(task, proposal), legacy_env)
        )
        legacy_observed = observe(legacy)
        results.append({
            'id': task.id,
            'expected': expected.model_dump(),
            'graph': {
                'kind': kind, 'agents': sorted(agents), 'tools': sorted(tools),
                'patchKinds': sorted(set().union(*patch_sets)),
                'routingCorrect': graph_error is None and expected.kind == kind and set(expected.agents) == agents,
                'requiredToolsFound': sorted(set(expected.mustCallTools) & tools),
                'outcomeSuccess': outcome_success(expected, graph, observed, legacy=False),
                'violations': violations, 'providerCalls': provider_calls,
                'latencyMs': graph_ms, 'fallbackReason': graph['source'].get('fallbackReason'),
                'error': graph_error,
            },
            'legacy': {
                'kind': legacy_observed[0], 'tools': sorted(legacy_observed[2]),
                'patchKinds': sorted(set().union(*legacy_observed[3])),
                'outcomeSuccess': outcome_success(expected, legacy, legacy_observed, legacy=True),
                'latencyMs': legacy_ms, 'error': legacy_error,
            },
        })

    count = len(results)
    required_count = sum(len(row['expected']['mustCallTools']) for row in results)
    found_count = sum(len(row['graph']['requiredToolsFound']) for row in results)
    routing = sum(row['graph']['routingCorrect'] for row in results) / count
    violations = sum(len(row['graph']['violations']) for row in results)
    outcomes = {path: sum(row[path]['outcomeSuccess'] for row in results) / count for path in ('graph', 'legacy')}
    latency = {}
    for path in ('graph', 'legacy'):
        samples = [row[path]['latencyMs'] for row in results]
        latency[path] = {'p50': percentile(samples, .50), 'p95': percentile(samples, .95)}
    gate = {
        'routingAtLeast90Percent': routing >= .90,
        'zeroInvariantViolations': violations == 0,
        'strictlyBetterOutcomeThanLegacy': (
            outcomes['graph'] > outcomes['legacy'] and not any(row['legacy']['error'] for row in results)
        ),
        'p95UnderDeadline': latency['graph']['p95'] < deadline_ms,
    }
    return {
        'fixture': SYNTHETIC_FIXTURE, 'taskCount': count,
        'routingAccuracy': routing, 'toolRecall': found_count / required_count if required_count else None,
        'outcomeSuccess': outcomes, 'invariantViolations': violations, 'latencyMs': latency,
        'deadlineMs': deadline_ms, 'gate': gate | {'passed': all(gate.values())}, 'tasks': results,
    }


def report_path(path):
    candidate = Path(path).expanduser()
    if {'evidence', 'datos-reales'} & set(candidate.parts):
        raise ValueError('Write reports outside evidence/ and datos-reales/')
    out = candidate.resolve()
    if {'evidence', 'datos-reales'} & set(out.parts):
        raise ValueError('Write reports outside evidence/ and datos-reales/')
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--validate-only', action='store_true', help='Validate the task set without a provider')
    parser.add_argument('--out', default=Path(tempfile.gettempdir()) / 'sum-assistant-eval.json', type=Path)
    args = parser.parse_args()
    try:
        proposal = synthetic_proposal()
        tasks = load_tasks(proposal)
        if args.validate_only:
            print(f'Validated {len(tasks)} tasks against {SYNTHETIC_FIXTURE} ({proposal.proposalId}, editVersion {proposal.editVersion}).')
            return 0

        env = dict(os.environ)
        if env.get('SUM_LLM_PROVIDER', '').strip().lower() in {'', 'disabled', 'none'}:
            raise ValueError('Set SUM_LLM_PROVIDER explicitly for a full evaluation')
        deadline = float(env.get('SUM_ASSISTANT_DEADLINE_MS', '20000'))
        if not math.isfinite(deadline) or deadline < 1:
            raise ValueError('SUM_ASSISTANT_DEADLINE_MS must be a finite number of milliseconds, at least 1')
        out = report_path(args.out)
    except (ValidationError, ValueError, OSError) as exc:
        parser.error(str(exc))

    from langsmith import tracing_context

    os.environ.pop('SUM_RAG_CORPUS_PATH', None)
    os.environ.pop('SUM_RAG_DATABASE_URL', None)
    os.environ['SUM_RAG_VECTOR_BACKEND'] = 'pgvector'
    os.environ['SUM_RAG_GENERATION_MODE'] = 'extractive'
    env.update({key: os.environ[key] for key in ('SUM_RAG_VECTOR_BACKEND', 'SUM_RAG_GENERATION_MODE')})
    env.pop('SUM_RAG_CORPUS_PATH', None)
    env.pop('SUM_RAG_DATABASE_URL', None)
    with tracing_context(enabled=False):
        report = asyncio.run(evaluate(tasks, proposal, env, deadline))
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(f"{'PASS' if report['gate']['passed'] else 'FAIL'}: {out}")
    return 0 if report['gate']['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
