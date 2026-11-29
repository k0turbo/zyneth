import {sessionGrant,publicFailure} from "../../backend/thesis/policy.mjs";
import {thesisRuntime} from "./runtime.mjs";
import {turnBudget} from "./state.js";
import type {ToolContext} from "eve/tools";

export async function invoke<T>(ctx:ToolContext, action:(service:Awaited<ReturnType<typeof thesisRuntime>>,grant:ReturnType<typeof sessionGrant>)=>Promise<T>):Promise<T> {
  try {
    const grant=sessionGrant(ctx.session),budget=turnBudget.get();
    if(budget.toolCalls>=10 || Date.now()-budget.startedAt>120000)throw Error("Turn budget exceeded");
    turnBudget.update(value=>({...value,toolCalls:value.toolCalls+1}));
    return await action(await thesisRuntime(),grant);
  } catch(error){throw publicFailure(error);}
}
