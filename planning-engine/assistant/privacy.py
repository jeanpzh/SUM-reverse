"""Privacy ingress/egress for the routed assistant (PA-ASSISTANT-2, design §3.2).

Wraps AdvisorPrivacyCodec (exact ids/full names) and adds a dictionary matcher for free
text: titles are stripped, accents folded, full names matched first, then surname tokens,
then typo-tolerant surnames (difflib ratio >= 0.85 for tokens of 5+ chars). This is catalog
lookup, not intent parsing.
"""
from __future__ import annotations

import difflib
import re
import unicodedata
from typing import Any

from pydantic import BaseModel

from advisor import AdvisorPrivacyCodec
from advisor_agent import _fast_sanitize_value
from models import AdvisorAnalyzeRequest

FUZZY_RATIO = 0.85
FUZZY_MIN_LEN = 5
AMBIGUOUS_PREFIX = "DOCENTE_AMBIGUO_"

_TITLES = frozenset({
    "doctor", "doctora", "dr", "dra", "profesor", "profesora", "prof", "profe",
    "ing", "ingeniero", "ingeniera", "mg", "magister", "lic", "licenciado", "licenciada",
    "docente", "maestro", "maestra", "sr", "sra", "srta",
})
_STOPWORDS = frozenset({
    "de", "del", "la", "las", "el", "los", "y", "o", "a", "en", "con", "sin", "por", "para",
    "que", "como", "cuanto", "cuantas", "cuantos", "puede", "puedo", "puedes", "sobre", "entre",
    "carga", "horas", "hora", "curso", "cursos", "seccion", "secciones", "horario", "horarios",
    "propuesta", "sabado", "sabados", "tarde", "manana", "lunes", "martes", "miercoles",
    "jueves", "viernes", "domingo", "subir", "bajar", "aumentar", "ampliar", "dividir",
    "evitar", "docentes", "profesores", "aula", "aulas", "laboratorio", "pendiente",
    "pendientes", "semana", "semanal", "minutos", "tope", "limite", "maximo", "minimo",
    "normativa", "contratado", "ordinario", "escenario", "opcion", "opciones", "simular",
    "teoria", "practica", "ciclo", "cuello", "botella", "resolver", "completar",
    "sala", "salas", "ambiente", "ambientes", "turno", "grupo", "grupos",
    "enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre",
    "setiembre", "octubre", "noviembre", "diciembre", "nada", "todo", "todos", "otra", "otro",
})
_ALIAS_TOKEN_RE = re.compile(r"^DOCENTE_(?:AMBIGUO_)?\d+$")
_ALIAS_RE = re.compile(r"DOCENTE_\d{3,}")
_AMBIGUOUS_RE = re.compile(r"DOCENTE_AMBIGUO_\d+")
_WORD_RE = re.compile(r"\w+")
_GAP_RE = re.compile(r"^[\s.,]*$")
# Free-text contact data (R06/R19): redacted before any text can leave the engine.
_EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_PHONE_RE = re.compile(r"(?<![\w+])(?:\+?51[\s-]?)?9\d{2}[\s-]?\d{3}[\s-]?\d{3}(?!\w)")
_DNI_RE = re.compile(r"(?<![\w-])\d{8}(?![\w-])")
REDACTED_EMAIL = "[CORREO]"
REDACTED_PHONE = "[TELEFONO]"
REDACTED_DNI = "[DNI]"
_HEALTH_DISCLOSURE_RE = re.compile(
    r"\b(?:diagn[oó]stico m[eé]dico|condici[oó]n m[eé]dica|motivo de salud)[ \t]*:[ \t]*[^,;.!?\n]+"
    r"|\bdiagnosticad[oa]s?[ \t]+con[ \t]+[^,;.!?\n]+",
    re.IGNORECASE,
)
REDACTED_HEALTH = "[SALUD]"


def redact_contact_pii(text: str, known_codes: frozenset[str] = frozenset()) -> str:
    """Replace e-mail addresses, Peruvian mobile numbers and 8-digit DNI with fixed markers.

    ``known_codes`` holds 8-digit catalogue codes (course/section ids) that must survive.
    """
    if not text:
        return text
    text = _EMAIL_RE.sub(REDACTED_EMAIL, text)
    text = _PHONE_RE.sub(REDACTED_PHONE, text)
    return _DNI_RE.sub(lambda m: m.group(0) if m.group(0) in known_codes else REDACTED_DNI, text)


def fold(text: str) -> str:
    """Lowercase + strip combining accents (casefold after NFKD)."""
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(c for c in decomposed if not unicodedata.combining(c)).casefold()


def _name_tokens(name: str) -> list[str]:
    return [tok for tok in _WORD_RE.findall(fold(name)) if tok not in _TITLES]


def teacher_name_map(proposal: AdvisorAnalyzeRequest | None) -> dict[str, str]:
    if proposal is None:
        return {}
    names: dict[str, str] = {t.id: (t.name or t.id) for t in proposal.teachers}
    for rt in proposal.referenceTeachers:
        names.setdefault(rt.id, rt.name or rt.id)
    return names


class AssistantPrivacyGate:
    """Implements contracts.PrivacyGate plus ambiguity helpers used by the entity tools."""

    def __init__(
        self,
        teacher_names: dict[str, str],
        extra_safe_words: set[str] | None = None,
        known_codes: set[str] | None = None,
        *,
        redact_health: bool = True,
    ) -> None:
        self.codec = AdvisorPrivacyCodec(teacher_names)
        self._known_codes = frozenset(known_codes or ())
        self._redact_health = redact_health
        self._id_to_alias: dict[str, str] = {}
        self._alias_to_id: dict[str, str] = {}
        for idx, t_id in enumerate(sorted(teacher_names), start=1):
            alias = f"DOCENTE_{idx:03d}"
            self._id_to_alias[t_id] = alias
            self._alias_to_id[alias] = t_id
        self._full_names: list[tuple[tuple[str, ...], str]] = []
        self._first_names: dict[str, str] = {}
        self._surnames: dict[str, set[str]] = {}
        for t_id, name in teacher_names.items():
            raw = name or ""
            if "," in raw:
                family_part, given_part = raw.split(",", 1)
                family, given = _name_tokens(family_part), _name_tokens(given_part)
                orders = [tuple(given + family), tuple(family + given)]
            else:
                toks = _name_tokens(raw)
                given, family = toks[:1], toks[1:] or toks
                orders = [tuple(toks)]
            if not given and not family:
                continue
            for seq in orders:
                if seq:
                    self._full_names.append((seq, t_id))
            if given:
                self._first_names[t_id] = given[0]
            for tok in [*given, *family]:
                if len(tok) >= 3:
                    self._surnames.setdefault(tok, set()).add(t_id)
        self._full_names.sort(key=lambda item: -len(item[0]))
        self._full_by_head: dict[str, list[tuple[tuple[str, ...], str]]] = {}
        for seq, t_id in self._full_names:
            self._full_by_head.setdefault(seq[0], []).append((seq, t_id))
        self._fuzzy_pool = [(s, len(s), ids) for s, ids in self._surnames.items() if len(s) >= FUZZY_MIN_LEN - 1]
        self._fuzzy_cache: dict[str, frozenset[str]] = {}
        self._safe_words = _STOPWORDS | (extra_safe_words or set())
        self._ambiguous_by_key: dict[tuple[str, ...], str] = {}
        self._ambiguous_candidates: dict[str, list[str]] = {}
        self._text_cache: dict[str, str] = {}

    def teacher_ids(self) -> list[str]:
        return sorted(self._id_to_alias)

    def alias_for(self, teacher_id: str) -> str | None:
        return self._id_to_alias.get(teacher_id)

    def resolve_alias(self, alias: str) -> str | None:
        return self._alias_to_id.get((alias or "").strip().upper())

    def ambiguous_candidates(self, token: str) -> list[str]:
        """DOCENTE_AMBIGUO_n -> candidate real teacherIds (empty if unknown)."""
        return list(self._ambiguous_candidates.get((token or "").strip().upper(), ()))

    def _ambiguous_token(self, candidates: set[str]) -> str:
        key = tuple(sorted(candidates))
        token = self._ambiguous_by_key.get(key)
        if token is None:
            token = f"{AMBIGUOUS_PREFIX}{len(self._ambiguous_by_key) + 1}"
            self._ambiguous_by_key[key] = token
            self._ambiguous_candidates[token] = list(key)
        return token

    def _token_candidates(self, tok: str, titled: bool = False) -> set[str]:
        if tok in _TITLES or len(tok) < 3:
            return set()
        if tok in self._safe_words:
            return set(self._surnames.get(tok, ())) if titled else set()
        exact = self._surnames.get(tok)
        if exact:
            return set(exact)
        if len(tok) < FUZZY_MIN_LEN:
            return set()
        cached = self._fuzzy_cache.get(tok)
        if cached is not None:
            return set(cached)
        found: set[str] = set()
        lt = len(tok)
        matcher = difflib.SequenceMatcher(None, autojunk=False)
        matcher.set_seq2(tok)
        for surname, ls, ids in self._fuzzy_pool:
            if 2 * min(lt, ls) < FUZZY_RATIO * (lt + ls):
                continue
            matcher.set_seq1(surname)
            if matcher.real_quick_ratio() >= FUZZY_RATIO and matcher.quick_ratio() >= FUZZY_RATIO and matcher.ratio() >= FUZZY_RATIO:
                found |= ids
        if len(self._fuzzy_cache) < 8192:
            self._fuzzy_cache[tok] = frozenset(found)
        return found

    def match_teachers(self, text: str) -> list[str]:
        """Free text / alias / ambiguous token -> candidate real teacherIds, best matches only."""
        if not text:
            return []
        found: list[str] = []
        for m in _AMBIGUOUS_RE.finditer(text.upper()):
            found += self.ambiguous_candidates(m.group())
        for m in _ALIAS_RE.finditer(text.upper()):
            t_id = self._alias_to_id.get(m.group())
            if t_id:
                found.append(t_id)
        if found:
            return list(dict.fromkeys(found))
        stripped = text.strip()
        if stripped in self._id_to_alias:
            return [stripped]
        toks = [t for t in _WORD_RE.findall(fold(text)) if t not in _TITLES]
        for i, head in enumerate(toks):
            for seq, t_id in self._full_by_head.get(head, ()):
                if tuple(toks[i:i + len(seq)]) == seq:
                    found.append(t_id)
        if found:
            return list(dict.fromkeys(found))
        per_token = [c for tok in toks if (c := self._token_candidates(tok))]
        if not per_token:
            return []
        narrowed = set.intersection(*per_token)
        result = narrowed or set.union(*per_token)
        return sorted(result)

    def sanitize_text(self, text: str) -> str:
        """Redact contact data and explicit health disclosures before exact name lookup."""
        if self._redact_health:
            text = _HEALTH_DISCLOSURE_RE.sub(REDACTED_HEALTH, text)
        return redact_contact_pii(self.codec.sanitize_text(text), self._known_codes)

    def pseudonymize_text(self, text: str) -> str:
        if not text:
            return text
        cached = self._text_cache.get(text)
        if cached is not None:
            return cached
        base = self.sanitize_text(text)
        matches = list(_WORD_RE.finditer(base))
        folded = [fold(m.group()) for m in matches]
        replace: list[str | None] = [None] * len(matches)
        consumed = [False] * len(matches)
        for i, m in enumerate(matches):
            if _ALIAS_TOKEN_RE.match(m.group()):
                replace[i] = m.group()
                consumed[i] = True
        for i in range(len(matches)):
            for seq, t_id in self._full_by_head.get(folded[i], ()):
                n = len(seq)
                if any(consumed[i:i + n]) or tuple(folded[i:i + n]) != seq:
                    continue
                alias = self._id_to_alias[t_id]
                for j in range(i, i + n):
                    replace[j] = alias
                    consumed[j] = True
                break
        for i in range(len(matches)):
            if consumed[i]:
                continue
            cands = self._token_candidates(folded[i], titled=i > 0 and folded[i - 1] in _TITLES)
            if not cands:
                continue
            replace[i] = self._id_to_alias[next(iter(cands))] if len(cands) == 1 else self._ambiguous_token(cands)
            consumed[i] = True
        for i in range(len(matches)):
            tok = replace[i]
            if not tok or not tok.startswith(AMBIGUOUS_PREFIX):
                continue
            for j in (i - 1, i + 1):
                if 0 <= j < len(matches) and replace[j] and not replace[j].startswith(AMBIGUOUS_PREFIX):
                    lo, hi = min(i, j), max(i, j)
                    if self._alias_to_id.get(replace[j]) in self._ambiguous_candidates.get(tok, ()) and _GAP_RE.match(
                        base[matches[lo].end():matches[hi].start()]
                    ):
                        replace[i] = replace[j]
                        break
        for i in range(len(matches) - 1):
            left, right = replace[i], replace[i + 1]
            if not (left and right and left.startswith(AMBIGUOUS_PREFIX) and right.startswith(AMBIGUOUS_PREFIX)):
                continue
            if not _GAP_RE.match(base[matches[i].end():matches[i + 1].start()]):
                continue
            shared = set(self._ambiguous_candidates.get(left, ())) & set(self._ambiguous_candidates.get(right, ()))
            if len(shared) == 1:
                resolved = self._id_to_alias[next(iter(shared))]
                replace[i] = replace[i + 1] = resolved
            elif len(shared) > 1:
                narrowed = self._ambiguous_token(shared)
                replace[i] = replace[i + 1] = narrowed
        for i in range(len(matches) - 1):
            nxt = replace[i + 1]
            if replace[i] is not None or nxt is None or not _GAP_RE.match(base[matches[i].end():matches[i + 1].start()]):
                continue
            if nxt.startswith(AMBIGUOUS_PREFIX):
                hits = [t for t in self._ambiguous_candidates.get(nxt, ()) if self._first_names.get(t) == folded[i]]
                if len(hits) == 1:
                    replace[i] = replace[i + 1] = self._id_to_alias[hits[0]]
            else:
                t_id = self._alias_to_id.get(nxt)
                if t_id and self._first_names.get(t_id) == folded[i]:
                    replace[i] = nxt
        if all(r is None or r == m.group() for r, m in zip(replace, matches)) and not any(
            replace[i] is not None and i > 0 and folded[i - 1] in _TITLES for i in range(len(matches))
        ):
            result = base
        else:
            result = self._render(base, matches, folded, replace)
        if len(self._text_cache) < 2048:
            self._text_cache[text] = result
        return result

    @staticmethod
    def _render(base: str, matches: list, folded: list[str], replace: list[str | None]) -> str:
        n = len(matches)
        drop = [False] * n
        for i in range(n):
            if replace[i] is None:
                continue
            j = i - 1
            while j >= 0 and replace[j] is None and folded[j] in _TITLES and _GAP_RE.match(base[matches[j].end():matches[j + 1].start()]):
                drop[j] = True
                j -= 1
        out: list[str] = []
        last = 0
        i = 0
        while i < n:
            m = matches[i]
            if drop[i]:
                out.append(base[last:m.start()])
                last = matches[i + 1].start()
                i += 1
                continue
            if replace[i] is None:
                i += 1
                continue
            out.append(base[last:m.start()])
            alias = replace[i]
            end = m.end()
            k = i + 1
            while k < n and replace[k] == alias and _GAP_RE.match(base[end:matches[k].start()]) and "," not in base[end:matches[k].start()]:
                end = matches[k].end()
                k += 1
            out.append(alias)
            last = end
            i = k
        out.append(base[last:])
        return "".join(out)

    def pseudonymize_value(self, value: Any) -> Any:
        """Deep fuzzy pseudonymization for model-authored free text (tool args, labels)."""
        if isinstance(value, BaseModel):
            value = value.model_dump(mode="json")
        if isinstance(value, str):
            return self.pseudonymize_text(value)
        if isinstance(value, (list, tuple)):
            return [self.pseudonymize_value(v) for v in value]
        if isinstance(value, dict):
            return {k: self.pseudonymize_value(v) for k, v in value.items()}
        return value

    def sanitize(self, value: Any) -> Any:
        """Deep exact pseudonymization and free-text redaction of tool results."""
        if isinstance(value, BaseModel):
            value = value.model_dump(mode="json")
        elif isinstance(value, tuple):
            value = list(value)
        return _fast_sanitize_value(self, value)

    def rehydrate_text(self, text: str) -> str:
        if not text:
            return text
        out = self.codec.rehydrate_text(text)
        if AMBIGUOUS_PREFIX in out:
            def _replace_ambiguous(match: re.Match[str]) -> str:
                cands = self._ambiguous_candidates.get(match.group(0), ())
                names = [self.codec.rehydrate_text(self._id_to_alias[cid]) for cid in cands if cid in self._id_to_alias]
                if len(names) == 1:
                    return names[0]
                if 2 <= len(names) <= 3:
                    return " o ".join(names)
                return "el docente mencionado"
            out = _AMBIGUOUS_RE.sub(_replace_ambiguous, out)
        if _ALIAS_RE.search(out):
            out = _ALIAS_RE.sub("el docente", out)
        return out


def build_privacy_gate(proposal: AdvisorAnalyzeRequest | None, *, redact_health: bool = True) -> AssistantPrivacyGate:
    safe: set[str] = set()
    codes: set[str] = set()
    if proposal is not None:
        for ident in [*(c.courseId for c in proposal.courses),
                      *(row.id for row in [*proposal.sections, *proposal.requirements, *proposal.rooms, *proposal.referenceRooms])]:
            codes.update(_DNI_RE.findall(ident or ""))
        for course in proposal.courses:
            safe.update(t for t in _WORD_RE.findall(fold(course.name or "")) if len(t) >= 3)
        for room in [*proposal.rooms, *proposal.referenceRooms]:
            safe.update(t for t in _WORD_RE.findall(fold(room.name or "")) if len(t) >= 3)
        surnames = {tok for name in teacher_name_map(proposal).values() for tok in _name_tokens(name)}
        safe -= surnames
    return AssistantPrivacyGate(teacher_name_map(proposal), safe, codes, redact_health=redact_health)
