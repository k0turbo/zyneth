import fs from "node:fs";
import {CLAUDE_MODEL} from "../backend/thesis/policy.mjs";

export function verifyAgentBuild() {
  const summary=JSON.parse(fs.readFileSync(new URL("../.eve/agent-summary.json",import.meta.url),"utf8"));
  if(summary.agent?.modelId!==`gateway/${CLAUDE_MODEL}`)throw Error("Compiled agent must use Claude Opus 5.5");
  const expected=["get_investment_universe","get_market_snapshot","get_portfolio","prepare_purchase","propose_basket"];
  const tools=summary.tools.map(tool=>tool.name).sort();
  if(JSON.stringify(tools)!==JSON.stringify(expected))throw Error("Compiled agent exposes unexpected tools");
  if(summary.schedules?.length)throw Error("Scheduled autonomous work is not enabled");
  console.log("Verified compiled Opus 5.5 identity and five restricted tools");
}
