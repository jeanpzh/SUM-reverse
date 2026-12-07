from __future__ import annotations

import pytest

from advisor import build_deterministic_analysis
from assistant.privacy import build_privacy_gate, fold
from test_assistant_tools import HERRERA, MENDOZA, QUISPE_DRAFT, QUISPE_REF, synthetic_proposal


def _gate():
    proposal = synthetic_proposal()
    return proposal, build_privacy_gate(proposal)


def test_aliases_match_deterministic_analysis_codec():
    proposal, gate = _gate()
    codec = build_deterministic_analysis(proposal)[3]
    for t_id, alias in codec._id_to_alias.items():
        assert gate.alias_for(t_id) == alias
        assert gate.resolve_alias(alias) == t_id


def test_titles_case_and_typos_map_to_unique_alias():
    _, gate = _gate()
    alias = gate.alias_for(HERRERA)
    for text in ("doctor herrera", "Prof. HERRERA", "dr. herera", "Dra Hérrera", "profesora Ana Herrera Salas"):
        out = gate.pseudonymize_text(text)
        assert out == alias, (text, out)


def test_names_inside_sentences_are_replaced_and_titles_dropped():
    _, gate = _gate()
    alias = gate.alias_for(HERRERA)
    out = gate.pseudonymize_text("¿Puedo subir al Prof. Herrera a 16 h en Arquitectura Avanzada?")
    assert alias in out
    assert "herrera" not in fold(out)
    assert "Prof" not in out
    assert "Arquitectura Avanzada" in out
    assert gate.pseudonymize_text("Carlos Méndoza dicta poco") == f"{gate.alias_for(MENDOZA)} dicta poco"


def test_shared_surname_yields_ambiguous_token_with_both_candidates():
    _, gate = _gate()
    out = gate.pseudonymize_text("sube la carga del profesor Quispe")
    assert "quispe" not in fold(out)
    token = next(w for w in out.split() if w.startswith("DOCENTE_AMBIGUO_"))
    assert sorted(gate.ambiguous_candidates(token)) == sorted([QUISPE_DRAFT, QUISPE_REF])
    assert gate.resolve_alias(token) is None
    assert gate.pseudonymize_text("quispe") == token
    assert gate.pseudonymize_text("Luis Quispe Rojas") == gate.alias_for(QUISPE_DRAFT)
    assert gate.pseudonymize_text("Ing. Quispe Rojas") == gate.alias_for(QUISPE_DRAFT)
    assert gate.pseudonymize_text("María Quispe") == gate.alias_for(QUISPE_REF)
    assert gate.pseudonymize_text("las salas de laboratorio") == "las salas de laboratorio"
    assert gate.pseudonymize_text("Prof. Salas") == gate.alias_for(HERRERA)


def test_rehydrate_inverts_aliases_and_ids_are_hidden():
    proposal, gate = _gate()
    text = f"Mover a {HERRERA} y a Carlos Mendoza"
    pseudo = gate.pseudonymize_text(text)
    assert HERRERA not in pseudo and "Mendoza" not in pseudo
    back = gate.rehydrate_text(pseudo)
    assert "Ana Herrera Salas" in back and "Carlos Mendoza" in back


def test_sanitize_is_deep_and_keeps_structural_keys():
    _, gate = _gate()
    payload = {"teacherId": HERRERA, "items": [{"name": "Carlos Mendoza"}], "Carlos Mendoza": 1}
    out = gate.sanitize(payload)
    blob = repr(out)
    assert HERRERA not in blob and "Mendoza" not in blob
    assert "teacherId" in out and "items" in out


def test_no_proposal_gate_is_identity():
    gate = build_privacy_gate(None)
    assert gate.pseudonymize_text("doctor herrera") == "doctor herrera"
    assert gate.resolve_alias("DOCENTE_001") is None


def test_surname_first_names_with_comma_are_matched():
    from assistant.privacy import AssistantPrivacyGate

    gate = AssistantPrivacyGate({"TCH-X1": "HERRERA SALAS, ANA", "TCH-X2": "PÉREZ GÓMEZ, JUAN"})
    alias = gate.alias_for("TCH-X1")
    for text in ("doctor herrera", "Prof. HERRERA", "dr. herera", "Ana Herrera", "Herrera Salas Ana"):
        assert gate.pseudonymize_text(text) == alias, text
    assert gate.pseudonymize_text("Juan Pérez") == gate.alias_for("TCH-X2")


def test_given_names_alone_are_masked_without_comma():
    _, gate = _gate()
    assert gate.pseudonymize_text("Carlos dicta") == f"{gate.alias_for(MENDOZA)} dicta"
    assert gate.pseudonymize_text("en julio") == "en julio"


def test_contact_pii_in_free_text_is_redacted():
    from assistant.privacy import redact_contact_pii

    _, gate = _gate()
    out = gate.pseudonymize_text(
        "Escribir a ana.herrera@unmsm.edu.pe o al +51 987 654 321, DNI 45871236, sobre Herrera"
    )
    assert "[CORREO]" in out and "@" not in out
    assert "[TELEFONO]" in out and "987" not in out
    assert "[DNI]" in out and "45871236" not in out
    assert "herrera" not in fold(out)
    assert redact_contact_pii("llamar al 987654321") == "llamar al [TELEFONO]"


def test_contact_pii_filter_keeps_planning_numbers():
    from assistant.privacy import redact_contact_pii

    for text in ("subir a 16 h", "sección 3 del ciclo 7", "curso 20W0601", "año 2026, 121 secciones", "1234567"):
        assert redact_contact_pii(text) == text


def test_catalogue_codes_survive_dni_filter_but_unknown_8_digits_do_not():
    proposal = synthetic_proposal()
    course = proposal.courses[0].model_copy(update={"courseId": "20118067"})
    section = proposal.sections[0].model_copy(update={"id": "20118075-1"})
    proposal = proposal.model_copy(update={"courses": [course, *proposal.courses[1:]], "sections": [section, *proposal.sections[1:]]})
    gate = build_privacy_gate(proposal)
    out = gate.pseudonymize_text("¿Por qué está pendiente 20118067 y la sección 20118075-1? DNI 45871236")
    assert "20118067" in out and "20118075-1" in out
    assert "45871236" not in out and "[DNI]" in out
    args = gate.pseudonymize_value({"courseId": "20118067", "note": "llamar al 45871236"})
    assert args["courseId"] == "20118067"
    assert args["note"] == "llamar al [DNI]"


def test_mixed_free_text_documents_privacy_coverage():
    from assistant.privacy import AssistantPrivacyGate, redact_contact_pii

    gate = AssistantPrivacyGate({HERRERA: "Ana Herrera Salas"}, known_codes={"20118067"})
    raw = ("Ana Herrera Salas y Aurora Ficticia, diagnóstico médico: migraña crónica; "
           "vive en Av. Inventada 123, aurora@example.invalid, +51 987 654 321, DNI 45871236. "
           "Curso 20118067, sección 3, turno de 12 h en 2026.")
    contact_only = redact_contact_pii(raw, frozenset({"20118067"}))
    assert "migraña crónica" in contact_only and "Ana Herrera Salas" in contact_only
    assert "[CORREO], [TELEFONO], DNI [DNI]" in contact_only
    expected = ("DOCENTE_001 y Aurora Ficticia, [SALUD]; vive en Av. Inventada 123, "
                "[CORREO], [TELEFONO], DNI [DNI]. Curso 20118067, sección 3, turno de 12 h en 2026.")
    assert gate.pseudonymize_text(raw) == expected
    assert gate.sanitize({"note": raw}) == {"note": expected}


@pytest.mark.parametrize("text", [
    "diagnosticada con migraña crónica",
    "Condición médica: asma",
    "MOTIVO DE SALUD: tratamiento médico",
])
def test_health_redaction_is_configurable_without_disabling_contact_filter(text):
    raw = f"{text}; contacto salud@example.invalid. Diagnóstico: faltan 3 secciones, 12 h."
    ending = "; contacto [CORREO]. Diagnóstico: faltan 3 secciones, 12 h."
    assert build_privacy_gate(None).pseudonymize_text(raw) == "[SALUD]" + ending
    assert build_privacy_gate(None, redact_health=False).pseudonymize_text(raw) == text + ending


def test_implicit_health_and_unrecognized_contact_formats_are_outside_pattern_coverage():
    raw = "Aurora Ficticia tiene asma, vive en Av. Inventada 123 y atiende al (01) 555-0140."
    assert build_privacy_gate(None).pseudonymize_text(raw) == raw
