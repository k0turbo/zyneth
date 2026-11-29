import {defineState} from "eve/context";

export const proposal = defineState<Record<string,unknown>|null>("zyneth.proposal",()=>null);
export const turnBudget = defineState("zyneth.turn-budget",()=>({startedAt:0,modelCalls:0,toolCalls:0}));
