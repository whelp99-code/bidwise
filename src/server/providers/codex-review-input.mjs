import {validateGenerativeInput,generativeRequestBody,validateGenerativeOutput,sha,GENERATIVE_PROMPT_VERSION} from '../generative-contract.mjs';

// Preparation only: this does not authorize transmission or start Codex.
// Reuse the product source/schema contract, not Responses billing or storage
// claims, which do not describe a ChatGPT-backed Codex session.
export function prepareCodexReviewInput(raw) {
  const {input,inputHash}=validateGenerativeInput(raw);
  const body=generativeRequestBody(input,'schema-only',4096);
  const prompt=body.instructions+'\n\n'+body.input[0].content[0].text;
  return {
    inputHash,
    promptVersion:GENERATIVE_PROMPT_VERSION,
    prompt,
    promptHash:sha(prompt),
    outputSchema:body.text.format.schema,
    validateResult(value) { return validateGenerativeOutput(value,input); },
  };
}
