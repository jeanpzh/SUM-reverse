# Programación académica con asistente

Versión de distribución: `planning-2026.11.10`. Requiere Docker Engine o
Docker Desktop con Compose 2.24+, Git y acceso a Internet para descargar las
imágenes y dependencias. No requiere Node, Python ni una cuenta de CopilotKit.

## Arranque

Clona el repositorio y ejecuta este comando desde la raíz:

```sh
docker compose -f compose.planning.yaml up --build -d --wait
```

Abre http://localhost:5180/local/programacion-academica. El asistente arranca
en modo determinista (`SUM_LLM_PROVIDER=disabled`), con búsqueda léxica en
el corpus local y sin credenciales de Bedrock. `SUM_PORT` cambia el puerto web.

## Activar chat con Bedrock

Configura la API key en la terminal y selecciona el proveedor explícitamente.
En Bash puedes introducir la clave sin guardarla en el historial:

```sh
read -rsp 'Bedrock API key: ' AWS_BEARER_TOKEN_BEDROCK; echo
export AWS_BEARER_TOKEN_BEDROCK
export SUM_LLM_PROVIDER=bedrock_converse
```

En PowerShell:

```powershell
$key = Read-Host 'Bedrock API key' -AsSecureString
$env:AWS_BEARER_TOKEN_BEDROCK = [System.Net.NetworkCredential]::new('', $key).Password
$env:SUM_LLM_PROVIDER = 'bedrock_converse'
```

Arranca el stack con la configuración del secreto:

```sh
docker compose -f compose.planning.yaml -f compose.planning-bedrock.yaml up --build -d --wait
```

Para esta variante usa los dos `-f` también en las operaciones posteriores.
Compose monta la clave como archivo en el motor y la exige al arrancar.
Para volver al modo determinista, elimina `SUM_LLM_PROVIDER` de la sesión y
ejecuta nuevamente el comando de arranque básico.

`AWS_REGION` cambia la región (por defecto `us-east-1`) y `SUM_LLM_MODEL` el
identificador de modelo o perfil (por defecto `us.amazon.nova-lite-v1:0`). La
clave debe tener acceso al modelo y región elegidos. El perfil predeterminado
puede usar inferencia entre regiones de EE. UU. Las llamadas a Bedrock consumen
la cuota de la clave.

## Uso y límites

La aplicación usa exclusivamente los escenarios sintéticos incorporados. No
monta snapshots, directorios personales ni archivos privados. No es un despliegue
público con autenticación: la web se publica solo en loopback; API y motor no
publican puertos en el host. Las pantallas y reglas existentes se conservan.

El consejero combina simulación determinista con el proveedor configurado. El
chat normativo usa el corpus público parcial revisado y conserva sus reglas de
abstención. La búsqueda léxica y la semántica pueden devolver «no determinado»
cuando no se confirma aplicabilidad o vigencia. Si Bedrock falla, el consejero
indica que recurrió al modo determinista.

## Operación

```sh
# Ver estado y diagnóstico (no contienen intencionalmente la clave)
docker compose -f compose.planning.yaml ps
docker compose -f compose.planning.yaml logs --tail 100 backend engine
# Parar conservando borradores y publicaciones
docker compose -f compose.planning.yaml down
# Actualizar al código descargado con git pull
docker compose -f compose.planning.yaml up --build -d --wait
```

Los borradores y publicaciones guardados explícitamente persisten en el volumen
`sum-planning_academic-drafts`. El chat sigue siendo estado local de la sesión.
`down` conserva el volumen; `down -v` lo elimina y pierde los datos guardados.
Para rotar la clave, actualiza la variable y recrea el motor:
`docker compose -f compose.planning.yaml -f compose.planning-bedrock.yaml up -d --force-recreate engine`.
No cambies los otros Compose: el simulador y el modo operador son independientes.

Decisión de red: Python comparte el espacio de red de la API, preservando el
contrato de conexión a loopback; nginx sigue enviando `/api` a NestJS.
Referencias: [secretos Compose](https://docs.docker.com/compose/how-tos/use-secrets/)
y [network_mode](https://docs.docker.com/reference/compose-file/services/#network_mode).

## Activar embeddings Bedrock y pgvector

La variante semántica monta la API key de Bedrock en la ingesta y en el motor.
Activa el chat solo si también exportas `SUM_LLM_PROVIDER=bedrock_converse`.
Con la clave configurada, ejecuta:

```sh
docker compose -f compose.planning.yaml -f compose.planning-rag.yaml up --build -d --wait
```

Este comando **autoriza y ejecuta la ingesta** del corpus público revisado:
arranca PostgreSQL/pgvector, espera a que esté disponible, ejecuta `rag_ingest.py`
y solo después inicia el motor. La ingesta llama a Bedrock y consume cuota; una
clave sin permiso para `amazon.titan-embed-text-v2:0` en la región elegida hará
fallar el job. Ese fallo queda visible y bloquea esta variante, sin fingir
recuperación semántica. No la ejecutes si solo quieres el modo léxico.

La ingesta es independiente de las consultas: nunca se escribe ni reindexa al
preguntar. Conserva modelo Titan V2, 1024 dimensiones y normalización. Las filas
usan IDs estables; repetir la ingesta no duplica artículos, pero puede volver a
solicitar sus embeddings. El índice se separa por modelo/dimensión/huella del
corpus. Cambiar solo la clave no exige otro índice. El volumen
`sum-planning_normative-vectors` conserva vectores al parar los contenedores.
La credencial PostgreSQL incluida es local al stack y la base no publica puertos;
no se debe reutilizar en un servidor público.

Para esta variante usa siempre los dos `-f`, también al detenerla o revisar
estado. Diagnóstico sin imprimir consultas ni secretos:

```sh
docker compose -f compose.planning.yaml -f compose.planning-rag.yaml ps -a
docker compose -f compose.planning.yaml -f compose.planning-rag.yaml logs --tail 60 rag-index engine
```

Si el motor pierde acceso al índice después del arranque, conserva la búsqueda
léxica y comunica el motivo. Los logs acotados `semantic_retrieval_degraded`
distinguen `not_configured`, `configuration_failed`, `index_missing`,
`index_mismatch` y `search_failed`. No incluyen excepciones del SDK, claves,
DSNs ni el texto de preguntas. El modo real de recuperación sigue visible en los
detalles de cada respuesta. La recuperación híbrida no confirma por sí sola la
vigencia normativa, el régimen docente ni una autorización de carga.
