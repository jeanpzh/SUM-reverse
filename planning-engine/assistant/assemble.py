"""Build the wire response using verified ledger entries and local egress."""
import logging

from assistant.contracts import ActionChip, AssistantTurnResponseV2, ConversationContext, FollowUp, TraceStepV2
from assistant.followups import select_followups
from assistant.router import dump
from assistant.writer import ANSWER_VERIFICATION_FAILED, verify_answer

logger = logging.getLogger('planning.assistant')
VERIFICATION_GAP_MESSAGE = 'La respuesta redactada no superó la verificación contra los datos de la programación.'


def _public_gaps(gaps, rehydrate):
    messages = []
    for gap in gaps:
        code, _, agent = gap.partition(': ')
        if code in {'specialist_model_limit', 'specialist_tool_limit'}:
            message = ('Quedó pendiente completar el diagnóstico de la programación.' if agent == 'diagnosis'
                       else 'La consulta quedó incompleta. Se muestran los resultados que se pudieron verificar.')
        elif code == ANSWER_VERIFICATION_FAILED:
            logger.warning('%s reasons=%s', ANSWER_VERIFICATION_FAILED, agent)
            message = VERIFICATION_GAP_MESSAGE
        else:
            message = rehydrate(gap)
        if message not in messages:
            messages.append(message)
    return messages


def merged_constraints(ctx, plan):
    constraints = {}
    incoming = ctx.incomingContext or ConversationContext()
    for constraint in [*incoming.activeConstraints, *(plan.constraints if plan else [])]:
        subject = constraint.subject
        if subject:
            subject = ctx.privacy.alias_for(subject) or ctx.privacy.pseudonymize_text(subject)
        key = (constraint.kind, subject)
        constraints.pop(key, None)
        constraints[key] = constraint
    return list(constraints.values())[-8:]


def _trace(ctx, registry):
    records = ctx.ledger.records
    owners = {}
    if any(record.agent == 'deterministic' for record in records):
        owners = {
            spec.name: agent
            for agent in ('diagnosis', 'entity', 'scenario', 'normative')
            for spec in registry.tools_for(agent)
        }
    stages_by_offset = {}
    for offset, stage in ctx.cache.get('trace', []):
        stages_by_offset.setdefault(offset, []).append(stage)

    rehydrate = ctx.privacy.rehydrate_text
    trace = []
    for index, record in enumerate(records):
        trace.extend(stages_by_offset.get(index, []))
        agent = owners.get(record.tool, 'guard') if record.agent == 'deterministic' else record.agent
        trace.append(TraceStepV2(
            agent=agent, tool=record.tool,
            label=rehydrate(record.label)[:200] or 'Herramienta',
            summary=rehydrate(record.summary)[:300] if record.summary else None,
        ))
    trace.extend(stages_by_offset.get(len(records), []))
    return trace[:16]


def _public_follow_up(ctx, chip: FollowUp) -> FollowUp:
    if isinstance(chip, str):
        return ctx.privacy.rehydrate_text(chip)
    label = ctx.privacy.rehydrate_text(chip.label)
    action = chip.action
    if action.kind == 'simulate_teacher_load':
        teacher_id = ctx.privacy.resolve_alias(action.teacherId)
        if teacher_id is None:
            return label
        action = action.model_copy(update={'teacherId': teacher_id})
    return ActionChip(label=label, action=action)


def assemble(ctx, request, answer, follow_ups, source, plan, registry):
    rehydrate = ctx.privacy.rehydrate_text
    answer = rehydrate(answer)[:4000]
    violations = verify_answer(ctx, answer)
    if violations:
        ctx.ledger.gaps.append(f'{ANSWER_VERIFICATION_FAILED}: {", ".join(violations)}')
        answer = (
            'No pude verificar la respuesta generada. Revisa los resultados adjuntos.'
            if ctx.ledger.options or ctx.ledger.citations or ctx.ledger.bottlenecks or ctx.ledger.audit
            else 'No pude verificar la respuesta generada.'
        )

    def display(model, fields):
        data = dump(model)
        for field in fields:
            value = data[field]
            data[field] = [rehydrate(text) for text in value] if isinstance(value, list) else rehydrate(value)
        return data

    options = sorted(ctx.ledger.options.values(), key=lambda o: not bool(o.recommended))[:4]
    incoming = ctx.incomingContext or ConversationContext()
    focused = {(e.kind, e.id): e for e in [*ctx.ledger.focusedEntities, *incoming.focusedEntities]}
    context = ConversationContext(
        focusedEntities=list(focused.values())[:8],
        lastOptionIds=[o.id for o in options] or incoming.lastOptionIds,
        activeConstraints=merged_constraints(ctx, plan),
    )
    clarification = dump(ctx.ledger.clarification)
    if clarification:
        clarification['question'] = rehydrate(clarification['question'])[:300]
        for candidate in clarification['candidates']:
            candidate['label'] = rehydrate(candidate['label'])[:200]
    proposal = request.proposal
    chosen_follow_ups = select_followups(ctx, plan, options, context, preset=follow_ups)
    assembled_citations = [display(c, ('title', 'article', 'excerpt')) for c in list(ctx.ledger.citations.values())[:8]]
    valid_citation_ids = {c['id'] for c in assembled_citations}
    audit = dump(ctx.ledger.audit)
    if audit:
        audit['disclaimer'] = rehydrate(audit['disclaimer'])[:300]
        for chk in audit['checks']:
            chk['title'] = rehydrate(chk['title'])[:160]
            chk['detail'] = rehydrate(chk['detail'])[:400]
            chk['items'] = [rehydrate(item)[:200] for item in chk['items']]
            chk['citationIds'] = [cid for cid in chk['citationIds'] if cid in valid_citation_ids]
    return AssistantTurnResponseV2(
        question=request.question, proposalId=getattr(proposal, 'proposalId', None),
        editVersion=getattr(proposal, 'editVersion', None), answer=answer,
        source=source, trace=_trace(ctx, registry),
        options=[display(o, ('label', 'summary', 'details')) for o in options],
        bottlenecks=[display(b, ('title', 'detail')) for b in ctx.ledger.bottlenecks[:12]],
        citations=assembled_citations,
        normativeStatus=ctx.ledger.normativeStatus, gaps=_public_gaps(ctx.ledger.gaps, rehydrate),
        followUps=[_public_follow_up(ctx, chip) for chip in chosen_follow_ups[:2]],
        clarification=clarification, context=context,
        audit=audit,
    )
