"""Reproducible performance benchmark for planning-engine hot paths."""
from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE_DIR = ROOT / "planning-engine"
sys.path.insert(0, str(ENGINE_DIR))

from advisor import AdvisorPrivacyCodec, build_deterministic_analysis
from models import AdvisorAnalyzeRequest, SolveScheduleRequest
from normative import NormativeRequest, NormativeRetriever
from solver import solve_academic_schedule


def build_fisi_scale_request(max_time: float = 2.5) -> SolveScheduleRequest:
    script = r"""
      import { registerHooks } from 'node:module'
      registerHooks({ resolve(specifier, context, next) {
        if (specifier.startsWith('.') && specifier.endsWith('.js')) {
          return next(specifier.slice(0, -3) + '.ts', context)
        }
        return next(specifier, context)
      } })
      const { createDemoCatalog } = await import('./backend/src/programacion-academica/demo-catalog.ts')
      console.log(JSON.stringify(createDemoCatalog()))
    """
    catalog = json.loads(
        subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=ROOT, text=True)
    )
    windows = catalog["windows"]
    courses, sections, requirements = [], [], []
    for course in catalog["courses"]:
        demand = 180 if course["cycle"] % 2 else 90
        courses.append({**course, "estimatedDemand": demand, "targetCapacity": 45})
        for ordinal in range(1, (demand + 44) // 45 + 1):
            sid = f"{course['courseId']}:{ordinal}"
            sections.append(
                dict(id=sid, courseId=course["courseId"], capacity=45, cycle=course["cycle"], ordinal=ordinal)
            )
            for order, session in enumerate(course["weeklySessions"]):
                requirements.append(
                    dict(
                        id=f"{sid}:{order}",
                        sectionId=sid,
                        courseId=course["courseId"],
                        order=order,
                        durationMinutes=session["durationMinutes"],
                        type=session["type"],
                    )
                )
    return SolveScheduleRequest.model_validate(
        dict(
            courses=courses,
            sections=sections,
            requirements=requirements,
            windows=windows,
            teachers=[
                dict(**t, maxWeeklyMinutes=600, availability=windows, facultyId="FISI", qualificationSource="synthetic")
                for t in catalog["referenceTeachers"]
            ],
            rooms=[dict(**r, availability=windows) for r in catalog["referenceRooms"]],
            planningPolicy=dict(period="2027-I"),
            maxTimeSeconds=max_time,
        )
    )


def make_patched(req: SolveScheduleRequest, initial, split: bool, budget: float) -> SolveScheduleRequest:
    assigned = {a.id for a in initial.assignments}
    analysis = AdvisorAnalyzeRequest(
        **{k: v for k, v in req.model_dump().items() if k in AdvisorAnalyzeRequest.model_fields},
        proposalId="bench-scale",
        editVersion=0,
        assignments=initial.assignments,
        diagnostics=initial.diagnostics,
        pending=[
            dict(sessionId=r.id, sectionId=r.sectionId, courseId=r.courseId, durationMinutes=r.durationMinutes)
            for r in req.requirements
            if r.id not in assigned
        ],
    )
    copy = req.model_copy(deep=True)
    for rec in build_deterministic_analysis(analysis)[2]:
        patch = rec.patch
        if patch.kind == "increase_teacher_load":
            for adj in patch.adjustments:
                next(t for t in copy.teachers if t.id == adj.teacherId).maxWeeklyMinutes = adj.nextMaxWeeklyMinutes
        elif patch.kind == "enable_planning_window":
            copy.planningPolicy.allowAfternoon = bool(patch.allowAfternoon)
            copy.planningPolicy.allowSaturday = bool(patch.allowSaturday)
        elif split and patch.kind == "change_delivery_mode":
            for c in copy.courses:
                if c.courseId in patch.courseIds:
                    c.deliveryMode = "split"
    copy.maxTimeSeconds = budget
    return copy


def main() -> None:
    req = build_fisi_scale_request(max_time=2.5)

    # 1. Solver full FISI scale (initial + 3 patched runs matching test_solver_scale)
    t0 = time.perf_counter()
    initial = solve_academic_schedule(req)
    t_initial = (time.perf_counter() - t0) * 1000

    req_nosplit = make_patched(req, initial, False, 0.8)
    t0 = time.perf_counter()
    res_nosplit = solve_academic_schedule(req_nosplit)
    t_nosplit = (time.perf_counter() - t0) * 1000

    req_split = make_patched(req, initial, True, 2.5)
    t0 = time.perf_counter()
    res_split = solve_academic_schedule(req_split)
    t_split = (time.perf_counter() - t0) * 1000

    # 2. Normative retrieval (200 queries, extractive mode)
    retriever = NormativeRetriever(env={"SUM_RAG_GENERATION_MODE": "extractive"})
    queries = [
        NormativeRequest(
            question=q,
            facultyId="FISI",
            academicPeriod="2027-I",
            asOf="2026-04-15",
            teacherType="ordinario",
        )
        for q in [
            "¿Cuál es la carga lectiva máxima de un docente ordinario de dedicación exclusiva?",
            "¿Qué duración tiene la hora académica y qué actividades cuentan como carga no lectiva?",
            "¿Cuándo aplica una excepción o ampliación de carga lectiva en pregrado?",
            "¿Cuál es el mínimo de horas lectivas para un docente a tiempo completo?",
        ]
    ]
    # Warmup once
    retriever.query(queries[0])
    t0 = time.perf_counter()
    for i in range(200):
        retriever.query(queries[i % len(queries)])
    t_normative = (time.perf_counter() - t0) * 1000

    # 3. AdvisorPrivacyCodec sanitize + rehydrate (1000 iterations with 91 teachers)
    teacher_names = {t.id: (t.name or t.id) for t in req.teachers}
    codec = AdvisorPrivacyCodec(teacher_names)
    sample_text = " ".join(
        f"El docente {t.name or t.id} ({t.id}) alcanza su tope semanal de 600 min."
        for t in req.teachers[:12]
    )
    t0 = time.perf_counter()
    for _ in range(1000):
        s = codec.sanitize_text(sample_text)
        _ = codec.rehydrate_text(s)
    t_privacy = (time.perf_counter() - t0) * 1000

    # 4. build_deterministic_analysis (100 iterations on full FISI scale)
    assigned = {a.id for a in initial.assignments}
    analysis_req = AdvisorAnalyzeRequest(
        **{k: v for k, v in req.model_dump().items() if k in AdvisorAnalyzeRequest.model_fields},
        proposalId="bench-scale",
        editVersion=0,
        assignments=initial.assignments,
        diagnostics=initial.diagnostics,
        pending=[
            dict(sessionId=r.id, sectionId=r.sectionId, courseId=r.courseId, durationMinutes=r.durationMinutes)
            for r in req.requirements
            if r.id not in assigned
        ],
    )
    t0 = time.perf_counter()
    for _ in range(100):
        build_deterministic_analysis(analysis_req)
    t_advisor = (time.perf_counter() - t0) * 1000

    results = {
        "solver_fisi_initial_ms": round(t_initial, 2),
        "solver_fisi_initial_assigned": len(initial.assignments),
        "solver_fisi_patched_nosplit_ms": round(t_nosplit, 2),
        "solver_fisi_patched_nosplit_assigned": len(res_nosplit.assignments),
        "solver_fisi_patched_split_ms": round(t_split, 2),
        "solver_fisi_patched_split_assigned": len(res_split.assignments),
        "solver_fisi_total_ms": round(t_initial + t_nosplit + t_split, 2),
        "normative_200_queries_ms": round(t_normative, 2),
        "privacy_codec_1000_roundtrips_ms": round(t_privacy, 2),
        "advisor_analysis_100_runs_ms": round(t_advisor, 2),
    }
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
