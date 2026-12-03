"""Reproducible local benchmark for the RAG & assistant stack (no AWS credentials required)."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "planning-engine"))

from langchain_core.documents import Document
from langchain_core.messages import AIMessage
from langchain_core.runnables import RunnableLambda

from advisor import AdvisorPrivacyCodec, build_deterministic_analysis
from advisor_agent import run_advisor_agent, run_cpsat_dry_run
from models import AdvisorAnalyzeRequest, AssignmentOutput, TimeInterval
from normative import NormativeRequest, NormativeRetriever
from normative_answer import documentary_answer, query_next_step
from normative_relevance import facets, focus_documents
from solver import solve_academic_schedule
sys.path.insert(0, str(ROOT / "benchmarks"))
from bench_engine import build_fisi_scale_request


class StubVectorRepo:
    def __init__(self, retriever: NormativeRetriever):
        self._docs = []
        for c in retriever.chunks:
            digest = hashlib.sha256(c["excerpt"].encode()).hexdigest()
            self._docs.append(
                Document(
                    page_content=c["excerpt"],
                    metadata=c | {"excerptSha256": digest, "_rag_similarity": 0.82},
                )
            )

    def search(self, query, eligible_ids, k=8):
        allowed = set(eligible_ids)
        return [d for d in self._docs if d.metadata["id"] in allowed][:k]


class StubNormativeModel:
    def with_structured_output(self, schema):
        def reply(messages):
            payload = json.loads(messages[1]["content"])
            refs = re.findall(r"\[[^\]]+\]", payload["documentaryDraft"])
            return schema.model_validate({
                "answer": "Resumen documental basado en " + " ".join(refs) + ".",
            })
        return RunnableLambda(reply)


class StubAdvisorModel:
    def bind_tools(self, tools):
        calls = {"n": 0}
        async def ainvoke(messages):
            calls["n"] += 1
            if calls["n"] == 1:
                return AIMessage(
                    content="",
                    tool_calls=[
                        {"id": "tc-1", "name": "inspect_bottlenecks", "args": {}},
                        {"id": "tc-2", "name": "simulate_patches_cpsat", "args": {"recommendation_ids": ["rec-enable-planning-window"]}},
                    ],
                )
            return AIMessage(
                content=json.dumps({
                    "summary": "Priorizar ventanas antes de evaluar cargas.",
                    "prioritizedIds": ["rec-enable-planning-window"],
                }),
                tool_calls=[],
            )
        return type("Bound", (), {"ainvoke": staticmethod(ainvoke)})()


def build_fisi_advisor_request():
    solve_req = build_fisi_scale_request()
    solved = solve_academic_schedule(solve_req)
    assigned_ids = {a.id for a in solved.assignments}
    pending = [
        {"sessionId": r.id, "sectionId": r.sectionId, "courseId": r.courseId, "durationMinutes": r.durationMinutes}
        for r in solve_req.requirements
        if r.id not in assigned_ids
    ]
    return AdvisorAnalyzeRequest(
        proposalId="bench-fisi-1",
        editVersion=0,
        courses=solve_req.courses,
        teachers=solve_req.teachers,
        rooms=solve_req.rooms,
        sections=solve_req.sections,
        requirements=solve_req.requirements,
        assignments=[
            AssignmentOutput(
                id=a.id,
                sectionId=a.sectionId,
                teacherId=a.teacherId,
                roomId=a.roomId,
                interval=TimeInterval(day=a.interval.day, startMinute=a.interval.startMinute, endMinute=a.interval.endMinute),
                sessionType=a.sessionType,
            )
            for a in solved.assignments
        ],
        pending=pending,
        diagnostics=solved.diagnostics,
        windows=solve_req.windows,
        startStepMinutes=solve_req.startStepMinutes,
        planningPolicy=solve_req.planningPolicy,
        referenceTeachers=[],
        referenceRooms=[],
        selectedRecommendationIds=["rec-enable-planning-window"],
    )


def main():
    advisor_req = build_fisi_advisor_request()
    summary, bottlenecks, recommendations, codec = build_deterministic_analysis(advisor_req)

    # 1. run_cpsat_dry_run (20 runs on full 56-course FISI problem)
    t0 = time.perf_counter()
    for _ in range(20):
        imp = run_cpsat_dry_run(advisor_req, recommendations, ["rec-enable-planning-window"])
    dry_run_20_ms = (time.perf_counter() - t0) * 1000

    # 2. run_advisor_agent (15 runs with 1 tool round: inspect_bottlenecks + simulate_patches_cpsat)
    async def run_agents():
        for _ in range(15):
            await run_advisor_agent(
                advisor_req,
                summary,
                bottlenecks,
                recommendations,
                codec,
                env={"SUM_LLM_TIMEOUT_MS": "8000"},
                model_factory=lambda _: (StubAdvisorModel(), "stub / nova-lite"),
                normative_context={"status": "supported", "citations": []},
            )

    t0 = time.perf_counter()
    asyncio.run(run_agents())
    advisor_agent_15_ms = (time.perf_counter() - t0) * 1000

    # 3. Normative hybrid retrieval + extractive (500 queries)
    base_ret = NormativeRetriever(env={"SUM_RAG_GENERATION_MODE": "extractive"})
    repo = StubVectorRepo(base_ret)
    hybrid_ext = NormativeRetriever(chunks=base_ret.chunks, repository=repo, env={"SUM_RAG_GENERATION_MODE": "extractive"})
    queries = [
        NormativeRequest(question="¿Cuál es la carga lectiva máxima de un docente ordinario TC?", facultyId="FISI", academicPeriod="2026-II", asOf="2026-04-01", teacherType="ordinario"),
        NormativeRequest(question="¿Cuántos minutos dura una hora lectiva académica?", facultyId="FISI", academicPeriod="2026-II", asOf="2026-04-01", teacherType="ordinario"),
        NormativeRequest(question="¿Quién aprueba la asignación de actividades lectivas?", facultyId="FISI", academicPeriod="2026-II", asOf="2026-04-01", teacherType="ordinario"),
        NormativeRequest(question="¿Cuánto es el sueldo o remuneración de un docente?", facultyId="FISI", academicPeriod="2026-II", asOf="2026-04-01", teacherType="ordinario"),
        NormativeRequest(question="¿Cuál es el límite para un docente contratado?", facultyId="FISI", academicPeriod="2026-II", asOf="2026-04-01", teacherType="contratado"),
    ]
    t0 = time.perf_counter()
    for i in range(500):
        hybrid_ext.query(queries[i % len(queries)])
    hybrid_extractive_500_ms = (time.perf_counter() - t0) * 1000

    # 4. Normative hybrid retrieval + mock LLM structured synthesis (100 queries, supported path)
    supported_chunks = [c | {"effectiveFrom": "2026-01-01", "reviewedAt": "2026-12-31"} for c in base_ret.chunks]
    supported_ret_base = NormativeRetriever(chunks=supported_chunks, env={"SUM_RAG_GENERATION_MODE": "extractive"})
    supported_repo = StubVectorRepo(supported_ret_base)
    hybrid_llm = NormativeRetriever(
        chunks=supported_chunks,
        repository=supported_repo,
        env={"SUM_LLM_TIMEOUT_MS": "5000"},
        model_factory=lambda _: (StubNormativeModel(), "stub / nova-lite"),
    )
    t0 = time.perf_counter()
    for _ in range(100):
        res = hybrid_llm.query(queries[0])
    hybrid_llm_100_ms = (time.perf_counter() - t0) * 1000

    # 5. Extractive answer synthesis & relevance focusing (2000 calls)
    sample_docs = list(base_ret._docs_by_id.values())
    sample_cits = list(base_ret._citations_by_id.values())
    p_ids = {sample_cits[0].id}
    t0 = time.perf_counter()
    for _ in range(2000):
        f = facets("¿Cuál es el máximo de horas lectivas para un profesor nombrado TC?")
        focus_documents(sample_docs, f, "¿Cuál es el máximo de horas lectivas para un profesor nombrado TC?")
        documentary_answer(sample_cits, p_ids, f, "ordinario", False)
        query_next_step(f, "ordinario", True, False)
    answer_synth_2000_ms = (time.perf_counter() - t0) * 1000

    # 6. Full envelope sanitize (1000 calls on 91-teacher advisor payload)
    from advisor_agent import _fast_sanitize_value
    envelope = {
        "summary": summary,
        "bottlenecks": [b.model_dump() for b in bottlenecks],
        "recommendations": [r.model_dump() for r in recommendations],
    }

    t0 = time.perf_counter()
    for _ in range(1000):
        json.dumps(_fast_sanitize_value(codec, envelope), ensure_ascii=False)
    envelope_sanitize_1000_ms = (time.perf_counter() - t0) * 1000

    print(json.dumps({
        "dry_run_20_ms": round(dry_run_20_ms, 2),
        "dry_run_projected_sessions": imp.projectedScheduledSessions,
        "advisor_agent_15_ms": round(advisor_agent_15_ms, 2),
        "hybrid_extractive_500_ms": round(hybrid_extractive_500_ms, 2),
        "hybrid_llm_100_ms": round(hybrid_llm_100_ms, 2),
        "hybrid_llm_mode": res.generation.mode if res.generation else None,
        "answer_synth_2000_ms": round(answer_synth_2000_ms, 2),
        "envelope_sanitize_1000_ms": round(envelope_sanitize_1000_ms, 2),
    }, indent=2))


if __name__ == "__main__":
    main()
