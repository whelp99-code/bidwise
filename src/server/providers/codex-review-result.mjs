import {validateGenerativeInput,validateGenerativeOutput,exactData,isUuid,genFail,GENERATIVE_PROMPT_VERSION} from '../generative-contract.mjs';

// Validation envelope, not proof that Codex executed. Only a trusted runner
// may attach execution evidence and persist this through an authorized service.
export function validateCodexReviewResult(raw) {
  const args=exactData(raw,['requestId','input','output','observedAt']);
  if(!isUuid(args.requestId)||typeof args.observedAt!=='string'||!Number.isFinite(Date.parse(args.observedAt))||new Date(args.observedAt).toISOString()!==args.observedAt)genFail('INPUT_INVALID');
  const {input,inputHash}=validateGenerativeInput(args.input);
  const analyses=validateGenerativeOutput(args.output,input);
  return {
    schemaVersion:1,provider:'CODEX',requestId:args.requestId,
    tenderId:input.tenderId,revisionId:input.revisionId,payloadHash:input.payloadHash,inputHash,
    promptVersion:GENERATIVE_PROMPT_VERSION,observedAt:args.observedAt,
    status:'REVIEW_REQUIRED',executionEvidence:'NOT_ATTACHED',
    modelVersion:null,semanticValidation:'NOT_RUN',analysisReady:false,
    publicationAllowed:false,billing:{basis:'UNKNOWN',chargedAmount:null},analyses,
  };
}
