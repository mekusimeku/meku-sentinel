/**
 * JSON Schemas sent as the model's structured-output constraint. The server re-validates everything:
 * the schema only helps the model, it is never trusted.
 */
import { AGENT_LIMITS } from './limits';

const proseArray = (maxItems: number) => ({
  type: 'array',
  maxItems,
  items: { type: 'string', maxLength: AGENT_LIMITS.maxProseChars },
});

/** PLAN output: { questions, tool_calls, uncertainties, claim_evidence_ids }. */
export function planSchema(toolNames: readonly string[], maxCalls: number): Record<string, unknown> {
  const toolName: Record<string, unknown> = toolNames.length > 0 ? { type: 'string', enum: [...toolNames] } : { type: 'string' };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['questions', 'tool_calls', 'uncertainties', 'claim_evidence_ids'],
    properties: {
      questions: proseArray(AGENT_LIMITS.maxQuestions),
      tool_calls: {
        type: 'array',
        maxItems: Math.max(0, Math.min(maxCalls, AGENT_LIMITS.maxToolCalls)),
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['tool', 'args'],
          properties: {
            tool: toolName,
            args: { type: 'object', additionalProperties: { type: 'string' } },
          },
        },
      },
      uncertainties: proseArray(AGENT_LIMITS.maxUncertainties),
      claim_evidence_ids: { type: 'array', maxItems: AGENT_LIMITS.maxClaimIds, items: { type: 'string' } },
    },
  };
}

/** EXPLAIN output: { sentences: [{ text, evidence_ids }] }. Evidence ids are constrained to known ids. */
export function explainSchema(factIds: readonly string[]): Record<string, unknown> {
  const idItem: Record<string, unknown> = factIds.length > 0 ? { type: 'string', enum: [...factIds] } : { type: 'string' };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['sentences'],
    properties: {
      sentences: {
        type: 'array',
        maxItems: AGENT_LIMITS.maxSentences,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['text', 'evidence_ids'],
          properties: {
            text: { type: 'string', maxLength: AGENT_LIMITS.maxSentenceChars },
            evidence_ids: { type: 'array', minItems: 1, maxItems: AGENT_LIMITS.maxEvidenceIdsPerSentence, items: idItem },
          },
        },
      },
    },
  };
}
