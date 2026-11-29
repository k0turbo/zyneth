import {gateway, wrapLanguageModel} from "ai";
import {CLAUDE_MODEL} from "../../backend/thesis/policy.mjs";

/// Both ordinary turns and compaction use this same model and per-call limits.
export function boundedOpus(model) {
  if (model.modelId !== CLAUDE_MODEL) throw Error("Zyneth requires Claude Opus 5.5");
  return wrapLanguageModel({model,middleware:{specificationVersion:"v4",async transformParams({params}) {
    return {...params,maxOutputTokens:Math.min(params.maxOutputTokens??4096,4096),
      abortSignal:AbortSignal.any([...(params.abortSignal?[params.abortSignal]:[]),AbortSignal.timeout(60000)])};
  }}});
}
export const opus = boundedOpus(gateway(CLAUDE_MODEL));
