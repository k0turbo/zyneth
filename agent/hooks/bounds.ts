import {defineHook} from "eve/hooks";
import {sessionGrant,CLAUDE_MODEL} from "../../backend/thesis/policy.mjs";
import {turnBudget} from "../lib/state.js";

export default defineHook({events:{
  "turn.started"(_event,ctx) {
    try {sessionGrant(ctx.session);}catch {ctx.cancel("A fresh, scoped authorization is required");return;}
    turnBudget.update(()=>({startedAt:Date.now(),modelCalls:0,toolCalls:0}));
  },
  "model.requested"(_event,ctx) {
    try {sessionGrant(ctx.session);}catch {ctx.cancel("Authorization expired or scope changed");return;}
    const budget=turnBudget.get();
    if(budget.modelCalls>=8 || Date.now()-budget.startedAt>120000){ctx.cancel("Turn budget reached; send a new prompt to continue");return;}
    turnBudget.update(value=>({...value,modelCalls:value.modelCalls+1}));
  },
  "model.started"(event,ctx) {
    if(![CLAUDE_MODEL,`gateway/${CLAUDE_MODEL}`].includes(event.data.modelId))ctx.cancel("Unexpected model identity");
  },
}});
