import {test} from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {setTimeout as sleep} from "node:timers/promises";
import {once} from "node:events";
import {issueAgentGrant} from "../../backend/thesis/policy.mjs";
import {AgentClient} from "../../backend/app/agent-client.mjs";

async function freePort() {
  const listener=net.createServer();listener.listen(0,"127.0.0.1");await once(listener,"listening");
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));return port;
}

test("compiled private agent accepts scoped creation and rejects cross-session access without model inference",{timeout:60000},async t=>{
  const port=await freePort(),url=`http://127.0.0.1:${port}`,secret="http-test-agent-credential-at-least-32-bytes";
  const env={...process.env,NODE_ENV:"production",EVE_TELEMETRY_DISABLED:"1",ZYNETH_AGENT_AUTH_SECRET:secret,
    WORKFLOW_LOCAL_BASE_URL:url,PORT:String(port),HOST:"127.0.0.1",EVE_SCHEDULES_DISABLED:"1"};
  for(const name of ["AI_GATEWAY_API_KEY","VERCEL_OIDC_TOKEN","OPENAI_API_KEY","ANTHROPIC_API_KEY","BASE_RPC_URL","ZYNETH_EXECUTION_CONFIG","ZYNETH_RESEARCH_FILE"])delete env[name];
  const child=spawn(process.execPath,[fileURLToPath(new URL("../../.output/server/index.mjs",import.meta.url))],
    {cwd:fileURLToPath(new URL("../../",import.meta.url)),env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  let logs="",exited=false;const consume=data=>{logs=(logs+data.toString()).slice(-8192);};
  child.stdout.on("data",consume);child.stderr.on("data",consume);child.once("exit",()=>{exited=true;});
  t.after(async()=>{
    if(exited)return;
    const ended=once(child,"exit");child.kill("SIGTERM");
    await Promise.race([ended,sleep(3000,undefined,{ref:false})]);
    child.stdout.destroy();child.stderr.destroy();child.unref();
  });
  let healthy=false;
  for(let i=0;i<150 && !exited;i++) {
    try {if((await fetch(`${url}/eve/v1/health`,{signal:AbortSignal.timeout(1000)})).ok){healthy=true;break;}}catch{}
    await sleep(100);
  }
  assert.ok(healthy,`Compiled server startup failed: ${logs}`);
  const send=(path,token,body)=>fetch(`${url}${path}`,{method:"POST",headers:{...(token?{authorization:`Bearer ${token}`} : {}),...(body?{"content-type":"application/json"}:{})},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(10000)});
  assert.equal((await send("/eve/v1/session")).status,401);
  const context={intentId:"00000000-0000-4000-8000-000000000001",chainId:8453,owner:"0x0000000000000000000000000000000000000030",vault:"0x0000000000000000000000000000000000000031",style:"safe",mode:"discuss",budgetUsdc:"0"};
  const creation=issueAgentGrant(context,secret),created=await send("/eve/v1/session",creation);
  assert.ok(created.ok,await created.clone().text());const {sessionId}=await created.json();assert.match(sessionId,/^wrun_/);
  const own=issueAgentGrant(context,secret,{sessionId}),foreign=issueAgentGrant(context,secret,{sessionId:"wrun_unowned"});
  assert.equal((await send(`/eve/v1/session/${sessionId}`,creation,{message:"Not authorized for continuation"})).status,401);
  for(const suffix of ["","/cancel","/compact","/clear","/end"])assert.equal((await send(`/eve/v1/session/${sessionId}${suffix}`,foreign)).status,401);
  assert.equal((await fetch(`${url}/eve/v1/session/${sessionId}/stream`,{headers:{authorization:`Bearer ${foreign}`},signal:AbortSignal.timeout(10000)})).status,401);
  assert.equal((await send(`/eve/v1/session/${sessionId}`,own,{message:"x".repeat(12001)})).status,400);
  assert.equal((await send(`/eve/v1/session/${sessionId}`,own,{message:[{type:"file",mediaType:"text/plain",data:"dGVzdA=="}]})).status,415);
  assert.equal((await send(`/eve/v1/session/${sessionId}`,own,{message:"Test",model:"other"})).status,400);
  const transport=new AgentClient({url,secret});
  const records=[],next=await transport.read({context,session_id:sessionId},0,value=>records.push(value),AbortSignal.timeout(10000));
  assert.ok(Number.isInteger(next)&&next>=0);assert.ok(records.every(value=>typeof value.type==="string"));
  const idle=await transport.create(context,AbortSignal.timeout(10000));assert.match(idle,/^wrun_/);
  const idleToken=issueAgentGrant(context,secret,{sessionId:idle});
  assert.ok((await send(`/eve/v1/session/${idle}/end`,idleToken,{reason:"Offline transport test complete"})).ok);
  assert.ok((await send(`/eve/v1/session/${sessionId}/end`,own,{reason:"Offline authorization test complete"})).ok);
});
