#!/usr/bin/env bash
# Levanta la planificación académica local (nginx → NestJS → motor Python) y la verifica de punta a punta.
#
#   scripts/planning-up.sh            construye, levanta y verifica (con Bedrock si hay clave)
#   scripts/planning-up.sh --sin-llm  modo determinista, sin Bedrock
#   scripts/planning-up.sh --check    solo verifica lo que ya está corriendo
#
# Clave de Bedrock: AWS_BEARER_TOKEN_BEDROCK o un archivo en SUM_BEDROCK_KEY_FILE
# (por defecto ~/.config/sum-planning/bedrock-key). Nunca se imprime ni se guarda en el repo.
# Solo datos sintéticos: no usa MATRICULA_SNAPSHOT_DIR ni datos-reales/.
set -euo pipefail
cd "$(dirname "$0")/.."

mode=up
llm=auto
for arg in "$@"; do
  case "$arg" in
    --check) mode=check ;;
    --sin-llm) llm=off ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Opción desconocida: $arg" >&2; exit 2 ;;
  esac
done

if [[ -n "${MATRICULA_SNAPSHOT_DIR:-}" ]]; then
  echo "MATRICULA_SNAPSHOT_DIR está definido; este script solo levanta datos sintéticos." >&2
  exit 2
fi

base="http://127.0.0.1:5180"
api="$base/api/local/programacion-academica/v1"
files=(-f compose.planning.yaml)
key_file="${SUM_BEDROCK_KEY_FILE:-$HOME/.config/sum-planning/bedrock-key}"

if [[ "$llm" == auto && -z "${AWS_BEARER_TOKEN_BEDROCK:-}" && -r "$key_file" ]]; then
  AWS_BEARER_TOKEN_BEDROCK="$(tr -d '\r\n' < "$key_file")"
  export AWS_BEARER_TOKEN_BEDROCK
fi
if [[ "$llm" == auto && -n "${AWS_BEARER_TOKEN_BEDROCK:-}" ]]; then
  files+=(-f compose.planning-bedrock.yaml)
  export SUM_LLM_PROVIDER="${SUM_LLM_PROVIDER:-bedrock_converse}"
  export SUM_LLM_MODEL="${SUM_LLM_MODEL:-us.amazon.nova-pro-v1:0}"
  echo "Asistente: Bedrock ($SUM_LLM_MODEL)"
else
  unset AWS_BEARER_TOKEN_BEDROCK
  export SUM_LLM_PROVIDER=disabled
  echo "Asistente: modo determinista (sin Bedrock; define AWS_BEARER_TOKEN_BEDROCK o $key_file para activarlo)"
fi

compose() { docker compose "${files[@]}" "$@"; }

if [[ "$mode" == up ]]; then
  compose up --build -d --wait
  # El motor comparte la red del backend (network_mode: service:backend). Si el backend se recreó,
  # el motor queda en la red del contenedor anterior y el backend ya no lo alcanza en 127.0.0.1:3220.
  # Recrearlo siempre lo vuelve a unir al backend vigente.
  compose up -d --wait --force-recreate --no-deps engine
fi

fail=0
check() {
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "OK    $label"; else echo "FALLA $label"; fail=1; fi
}

check "backend → motor (127.0.0.1:3220/health)" \
  compose exec -T backend node -e "fetch('http://127.0.0.1:3220/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
check "frontend /local/programacion-academica" \
  curl -fsS -o /dev/null "$base/local/programacion-academica"
check "catálogo de planificación" \
  sh -c "curl -fsS '$api/catalogo' | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>process.exit(JSON.parse(s).courses.length>0?0:1))'"
check "consulta normativa (frontend → NestJS → motor)" \
  curl -fsS -o /dev/null -H 'Content-Type: application/json' -H "Origin: $base" \
    -d '{"question":"¿Cuál es la carga lectiva máxima?","facultyId":"FISI","academicPeriod":"2027-I","asOf":"2026-11-10","teacherType":"ordinario"}' \
    "$api/normativa/consultas"
check "ofertas de matrícula 2027-I" \
  curl -fsS -o /dev/null "$base/api/local/matricula-regular/v1/ofertas"
check "perfiles de estudiante" \
  curl -fsS -o /dev/null "$base/api/local/perfiles/v1/perfiles"

if command -v tailscale >/dev/null 2>&1; then
  # Solo las URLs de tailscale serve que apuntan a este frontend.
  urls="$(tailscale serve status 2>/dev/null | awk '/^https:\/\//{url=$1} /proxy http:\/\/127\.0\.0\.1:5180$/{print url}' | sort -u || true)"
  if [[ -n "$urls" ]]; then printf 'Tailscale:\n%s\n' "$urls"; fi
fi

echo
echo "Planificación:  $base/local/programacion-academica"
echo "Estudiante:     $base/local/login  (con oferta activada: /local/login?runId=…)"
if [[ "$fail" -ne 0 ]]; then
  echo "Alguna verificación falló. Logs: docker compose ${files[*]} logs --tail 80" >&2
  exit 1
fi
echo "Todo verificado."
