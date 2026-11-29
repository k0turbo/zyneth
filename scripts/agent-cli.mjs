import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {verifyAgentBuild} from "./verify-agent-build.mjs";

const command=process.argv[2];
if(!["build","start"].includes(command))throw Error("Expected build or start");
const env={...process.env,EVE_TELEMETRY_DISABLED:"1"};
if(command==="start") {
  const port=Number(process.env.ZYNETH_AGENT_PORT??3002);
  if(!Number.isInteger(port)||port<1||port>65535)throw Error("Invalid ZYNETH_AGENT_PORT");
  process.env.HOST=process.env.HOST??"127.0.0.1";process.env.PORT=String(port);
  process.env.EVE_TELEMETRY_DISABLED="1";process.env.EVE_SCHEDULES_DISABLED="1";process.env.NODE_ENV="production";
  try {
    if(!(process.env.AI_GATEWAY_API_KEY||process.env.VERCEL_OIDC_TOKEN) || Buffer.byteLength(process.env.ZYNETH_AGENT_AUTH_SECRET??"")<32)throw Error();
    const {thesisRuntime}=await import("../agent/lib/runtime.mjs");
    const service=await thesisRuntime();await service.research();verifyAgentBuild();
    await import("../.output/server/index.mjs");
  } catch {console.error("Agent startup failed. Configure server model credentials, scoped authorization, reviewed deployments and research.");process.exitCode=1;}
} else {
const child=spawn(process.execPath,[fileURLToPath(new URL("../node_modules/eve/bin/eve.js",import.meta.url)),"build","--skip-sandbox-prewarm"],{env,stdio:"inherit",windowsHide:true});
for(const signal of ["SIGINT","SIGTERM"])process.once(signal,()=>child.kill(signal));
child.once("error",()=>{console.error("Agent command could not start");process.exitCode=1;});
child.once("exit",code=>{
  process.exitCode=code??1;
  if(code===0 && command==="build") {
    try {verifyAgentBuild();}catch {console.error("Compiled agent failed model/tool verification");process.exitCode=1;}
  }
});
}
