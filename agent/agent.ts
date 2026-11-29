import {defineAgent} from "eve";
import {opus} from "./lib/model.mjs";

export default defineAgent({
  model:opus,
  modelContextWindowTokens:1000000,
  compaction:{model:opus,modelContextWindowTokens:1000000},
  defaultTools:false,
  tool:false,
  // Included message allowance is reserved persistently by the authenticated application.
  // Turn/model bounds remain active; a lifetime token cap must not strand a renewing allowance.
  limits:{sessionTimeoutMs:24*60*60*1000,sessionUsage:false},
  experimental:{workflow:{retention:0}},
});
