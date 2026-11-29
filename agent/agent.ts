import {defineAgent} from "eve";
import {opus} from "./lib/model.mjs";

export default defineAgent({
  model:opus,
  modelContextWindowTokens:1000000,
  compaction:{model:opus,modelContextWindowTokens:1000000},
  defaultTools:false,
  tool:false,
  limits:{sessionTimeoutMs:24*60*60*1000,sessionUsage:({total})=>
    total.inputTokens-total.cacheReadTokens>=150000 || total.outputTokens>=30000 || (total.costUsd??0)>=2},
  experimental:{workflow:{retention:0}},
});
