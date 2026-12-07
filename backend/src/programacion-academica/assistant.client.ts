import { HttpException } from '@nestjs/common'
import { validateAcademicAssistantResponse } from '../../../shared/programacion-academica-api.mjs'
import type {
  AcademicAssistantRequest,
  AcademicAssistantResponse,
  AcademicCatalog,
  AcademicPlanningResources,
  AcademicProposal,
} from '../../../shared/programacion-academica-api.mjs'
import type { GeneratorInput, RequiredSession } from './generator.types.js'
import { buildPythonAdvisorProposalPayload, engineUrl } from './planning-engine.client.js'

export interface AssistantProposalContext {
  proposal: AcademicProposal
  input: GeneratorInput
  resources: AcademicPlanningResources
  requirements: RequiredSession[]
  catalog: AcademicCatalog
}

export async function runAcademicAssistantTurn(
  request: AcademicAssistantRequest,
  proposalContext: AssistantProposalContext | null,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<AcademicAssistantResponse> {
  const baseUrl = engineUrl()
  if (!baseUrl) {
    throw new HttpException(
      { error: { code: 'ASSISTANT_UNAVAILABLE', message: 'El motor del asistente no está disponible en este entorno.' } },
      503,
    )
  }

  const payload = {
    question: request.question.trim(),
    intent: request.intent ?? 'auto',
    ...(request.action ? { action: request.action } : {}),
    normativeScope: request.normativeScope,
    ...(request.focusedSectionId ? { focusedSectionId: request.focusedSectionId } : {}),
    ...(request.previousTurns?.length ? { previousTurns: request.previousTurns } : {}),
    ...(request.context !== undefined ? { context: request.context } : {}),
    proposal: proposalContext
      ? buildPythonAdvisorProposalPayload(
          proposalContext.proposal,
          proposalContext.input,
          proposalContext.resources,
          proposalContext.requirements,
          proposalContext.catalog,
          undefined,
          request.reviewContext,
        )
      : null,
  }

  let response: Response
  try {
    response = await fetchImpl(`${baseUrl}/v1/assistant/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(35000),
    })
  } catch {
    throw new HttpException(
      { error: { code: 'ASSISTANT_UNAVAILABLE', message: 'No se pudo conectar con el motor del asistente.' } },
      503,
    )
  }

  if (!response.ok) {
    if (response.status === 400 || response.status === 422) {
      throw new HttpException(
        { error: { code: 'INVALID_REQUEST', message: 'La consulta al asistente no cumple el formato esperado.' } },
        400,
      )
    }
    throw new HttpException(
      { error: { code: 'ASSISTANT_UPSTREAM_ERROR', message: 'El motor del asistente devolvió un error al analizar la solicitud.' } },
      502,
    )
  }

  let body: unknown
  try {
    body = await response.json()
    validateAcademicAssistantResponse(body, request)
  } catch {
    throw new HttpException(
      { error: { code: 'ASSISTANT_UPSTREAM_ERROR', message: 'El motor del asistente devolvió una respuesta fuera de contrato.' } },
      502,
    )
  }

  return body as AcademicAssistantResponse
}
