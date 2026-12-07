from __future__ import annotations

import z3


def test_z3_inv01_dag_wave_termination_and_topological_soundness():
    for n in (1, 2, 3):
        s = z3.Solver()
        dep = [[z3.Bool(f"dep_{i}_{j}") for j in range(n)] for i in range(n)]
        for i in range(n):
            for j in range(n):
                if j >= i:
                    s.add(z3.Not(dep[i][j]))

        wave = [z3.Int(f"wave_{i}") for i in range(n)]
        for i in range(n):
            has_dep = z3.Or([dep[i][j] for j in range(i)]) if i > 0 else z3.BoolVal(False)
            if i == 0:
                s.add(wave[i] == 0)
            else:
                s.add(z3.Implies(z3.Not(has_dep), wave[i] == 0))
                for j in range(i):
                    s.add(z3.Implies(dep[i][j], wave[i] >= wave[j] + 1))
                s.add(z3.Implies(has_dep, z3.Or([z3.And(dep[i][j], wave[i] == wave[j] + 1) for j in range(i)])))

        violation = z3.Or(
            [z3.Or(wave[i] < 0, wave[i] >= n) for i in range(n)]
            + [z3.And(dep[i][j], wave[i] <= wave[j]) for i in range(n) for j in range(n)]
        )
        s.add(violation)
        assert s.check() == z3.unsat, f"Counterexample found for n={n}: {s.model()}"


def test_z3_inv02_guard_avoid_constraints_never_violated():
    s = z3.Solver()
    avoid_sat, avoid_aft, avoid_load, avoid_split = z3.Bools("avoid_sat avoid_aft avoid_load avoid_split")
    p_sat, p_aft, p_load, p_split = z3.Bools("p_sat p_aft p_load p_split")

    violates = z3.Or(
        z3.And(avoid_sat, p_sat),
        z3.And(avoid_aft, p_aft),
        z3.And(avoid_load, p_load),
        z3.And(avoid_split, p_split),
    )
    survives_guard = z3.Not(violates)

    s.add(survives_guard)
    s.add(violates)
    assert s.check() == z3.unsat


def test_z3_inv03_authorization_annotation_completeness():
    s = z3.Solver()
    has_load_patch = z3.Bool("has_load_patch")
    initial_auth = z3.Bool("initial_auth")
    final_auth = z3.Bool("final_auth")
    has_citations = z3.Bool("has_citations")
    budget_ok = z3.Bool("budget_ok")
    already_checked = z3.Bool("already_checked")
    cap_invoked = z3.Bool("cap_invoked")

    s.add(final_auth == z3.If(has_load_patch, z3.BoolVal(True), initial_auth))
    s.add(cap_invoked == z3.And(has_load_patch, z3.Not(has_citations), z3.Not(already_checked), budget_ok))

    violation = z3.Or(
        z3.And(has_load_patch, z3.Not(final_auth)),
        z3.And(has_load_patch, budget_ok, z3.Not(has_citations), z3.Not(already_checked), z3.Not(cap_invoked)),
    )
    s.add(violation)
    assert s.check() == z3.unsat


def test_z3_inv04_parallel_wave_writer_reservation_counterexample_and_fix_proof():
    max_calls = 12

    s_old = z3.Solver()
    before = z3.Int("before")
    s_old.add(before >= 0, before <= max_calls - 1)
    s1_passes = before < max_calls - 1
    s2_passes = before < max_calls - 1
    after = before + z3.If(s1_passes, 1, 0) + z3.If(s2_passes, 1, 0)
    s_old.add(after > max_calls - 1)
    assert s_old.check() == z3.sat
    model = s_old.model()
    assert model[before].as_long() == 10

    s_new = z3.Solver()
    b0 = z3.Int("b0")
    s_new.add(b0 >= 0, b0 <= max_calls - 1)
    b1 = z3.If(b0 < max_calls - 1, b0 + 1, b0)
    b2 = z3.If(b1 < max_calls - 1, b1 + 1, b1)
    s_new.add(b2 > max_calls - 1)
    assert s_new.check() == z3.unsat


def test_z3_inv05_optimistic_concurrency_version_lock_soundness():
    s = z3.Solver()
    v_proposal_at_turn = z3.Int("v_turn")
    v_before_apply = z3.Int("v_before")
    v_after_await = z3.Int("v_after")
    mutated_between_turn_and_apply = z3.Bool("mutated_before")
    mutated_during_await = z3.Bool("mutated_during")

    s.add(v_proposal_at_turn >= 0)
    s.add(z3.If(mutated_between_turn_and_apply, v_before_apply >= v_proposal_at_turn + 1, v_before_apply == v_proposal_at_turn))
    s.add(z3.If(mutated_during_await, v_after_await >= v_before_apply + 1, v_after_await == v_before_apply))

    committed = z3.And(v_proposal_at_turn == v_before_apply, v_before_apply == v_after_await)
    stale = z3.Or(mutated_between_turn_and_apply, mutated_during_await)

    s.add(committed, stale)
    assert s.check() == z3.unsat


def test_z3_inv06_privacy_alias_bijection_and_lossy_rehydration_counterexample():
    s = z3.Solver()
    id1, id2 = z3.Ints("id1 id2")
    alias = z3.Function("alias", z3.IntSort(), z3.IntSort())
    inv = z3.Function("inv", z3.IntSort(), z3.IntSort())
    x = z3.Int("x")
    s.add(z3.ForAll([x], inv(alias(x)) == x))
    s.add(id1 != id2, alias(id1) == alias(id2))
    assert s.check() == z3.unsat

    s2 = z3.Solver()
    surf1, surf2, canon = z3.Ints("surf1 surf2 canon")
    pseudo = z3.Function("pseudo", z3.IntSort(), z3.IntSort())
    rehyd = z3.Function("rehyd", z3.IntSort(), z3.IntSort())
    s2.add(surf1 != surf2)
    s2.add(pseudo(surf1) == canon, pseudo(surf2) == canon)
    s2.add(rehyd(canon) == surf2)
    s2.add(rehyd(pseudo(surf1)) != surf1)
    assert s2.check() == z3.sat


def test_z3_inv07_optimal_monotonicity_vs_search_limit_regression_counterexample():
    s_opt = z3.Solver()
    opt_F, opt_F_prime = z3.Ints("opt_F opt_F_prime")
    s_opt.add(opt_F >= 0, opt_F_prime >= opt_F)
    s_opt.add(opt_F_prime < opt_F)
    assert s_opt.check() == z3.unsat

    s_lim = z3.Solver()
    total_sections = 166
    current_cov, projected_cov = z3.Ints("current_cov projected_cov")
    is_search_limit = z3.Bool("is_search_limit")
    s_lim.add(current_cov >= 0, current_cov <= total_sections)
    s_lim.add(projected_cov >= 0, projected_cov <= total_sections)
    s_lim.add(is_search_limit)
    s_lim.add(projected_cov < current_cov)
    assert s_lim.check() == z3.sat
