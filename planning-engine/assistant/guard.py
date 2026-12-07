"""Deterministic constraint enforcement and authorization annotations over verified options."""
from assistant.contracts import ToolRejected


def _active_avoid_kinds(ctx, plan=None) -> set[str]:
    kinds: set[str] = set()
    for c in ctx.cache.get('constraints', []):
        if isinstance(c, dict) and isinstance(c.get('kind'), str):
            kinds.add(c['kind'])
    if ctx.incomingContext:
        kinds |= {c.kind for c in ctx.incomingContext.activeConstraints}
    if plan and getattr(plan, 'constraints', None):
        kinds |= {c.kind for c in plan.constraints}
    return kinds & {'avoid_saturday', 'avoid_afternoon', 'avoid_load_increase', 'avoid_split'}


def _violates_avoid(option, avoid_kinds: set[str]) -> bool:
    if not avoid_kinds:
        return False
    for patch in option.patches:
        if patch.kind == 'increase_teacher_load' and 'avoid_load_increase' in avoid_kinds:
            return True
        if patch.kind == 'change_delivery_mode' and 'avoid_split' in avoid_kinds:
            return True
        if patch.kind == 'enable_planning_window':
            if patch.allowSaturday and 'avoid_saturday' in avoid_kinds:
                return True
            if patch.allowAfternoon and 'avoid_afternoon' in avoid_kinds:
                return True
    return False


def _ensure_scenario_options(ctx, registry, plan):
    steps = getattr(plan, 'steps', None) or []
    if (ctx.ledger.options or not any(step.agent == 'scenario' for step in steps)
            or ctx.cache.get('teacher_load_amount_needed')
            or any(record.tool == 'simulate_review_resolution' for record in ctx.ledger.records)):
        return
    if ctx.budget.expired() or ctx.budget.tool_calls >= ctx.budget.max_tool_calls:
        ctx.ledger.gaps.append('scenario_fallback_skipped: budget')
        return
    constraints = [
        {k: v for k, v in c.items() if v is not None}
        for c in ctx.cache.get('constraints', [])
        if isinstance(c, dict) and c.get('kind')
    ]
    try:
        registry.invoke(ctx, 'guard', 'suggest_options', {'constraints': constraints})
    except ToolRejected:
        ctx.ledger.gaps.append('scenario_fallback_skipped: rejected')


def _turn_constraint_kinds(ctx, plan=None) -> set[str]:
    kinds: set[str] = set()
    if plan and getattr(plan, 'constraints', None):
        kinds |= {c.kind for c in plan.constraints}
    return kinds


def guard(ctx, registry, plan=None):
    avoid_kinds = _active_avoid_kinds(ctx, plan)
    if avoid_kinds and ctx.ledger.options:
        for key in list(ctx.ledger.options):
            if _violates_avoid(ctx.ledger.options[key], avoid_kinds):
                del ctx.ledger.options[key]

    _ensure_scenario_options(ctx, registry, plan)

    if avoid_kinds and ctx.ledger.options:
        for key in list(ctx.ledger.options):
            if _violates_avoid(ctx.ledger.options[key], avoid_kinds):
                del ctx.ledger.options[key]

    turn_kinds = _turn_constraint_kinds(ctx, plan)
    required_patch_kinds: set[str] = set()
    if 'block_teacher_time' in turn_kinds:
        required_patch_kinds.add('restrict_teacher_availability')
    if 'restrict_course_window' in turn_kinds:
        required_patch_kinds.add('restrict_course_window')
    if ctx.ledger.options:
        targeted_keys = [
            key
            for key, opt in ctx.ledger.options.items()
            if (
                required_patch_kinds <= {p.kind for p in opt.patches}
                if required_patch_kinds
                else bool({'restrict_teacher_availability', 'restrict_course_window'} & {p.kind for p in opt.patches})
            )
        ]
        if targeted_keys:
            for key in list(ctx.ledger.options):
                if key not in targeted_keys:
                    del ctx.ledger.options[key]
            if not any(ctx.ledger.options[k].recommended for k in targeted_keys):
                first_key = targeted_keys[0]
                ctx.ledger.options[first_key] = ctx.ledger.options[first_key].model_copy(
                    update={'recommended': True},
                )

    needs_cap = False
    for key, option in ctx.ledger.options.items():
        if any(patch.kind == 'increase_teacher_load' for patch in option.patches):
            ctx.ledger.options[key] = option.model_copy(update={'requiresAuthorization': True})
            needs_cap = True
    already_checked_cap = any(record.tool == 'get_load_cap' for record in ctx.ledger.records)
    if not needs_cap or ctx.ledger.citations or already_checked_cap:
        return
    if ctx.budget.expired() or ctx.budget.tool_calls >= ctx.budget.max_tool_calls:
        ctx.ledger.gaps.append('load_cap_not_checked: budget')
        return
    try:
        registry.invoke(ctx, 'guard', 'get_load_cap', {
            'teacher_type': ctx.normativeScope.teacherType,
        })
    except ToolRejected:
        ctx.ledger.gaps.append('load_cap_not_checked: rejected')
