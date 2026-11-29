import fs from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {FetchRequest,JsonRpcProvider} from "ethers";
import {compileBuild} from "./compile.mjs";
import {prepareFoundation,verifyFoundation} from "../backend/mainnet-deployment.mjs";

const root=fileURLToPath(new URL("../",import.meta.url));
async function jsonFile(filename,limit){
  const file=await fs.open(filename,"r");
  try{if((await file.stat()).size>limit)throw Error("Oversize input");const buffer=Buffer.alloc(limit+1),{bytesRead}=await file.read(buffer,0,buffer.length,0);
    if(bytesRead>limit)throw Error("Oversize input");return JSON.parse(buffer.subarray(0,bytesRead).toString("utf8"));
  }finally{await file.close();}
}
function rpcProvider(url){
  const parsed=new URL(url);
  if(parsed.protocol!=="https:"&&!(parsed.protocol==="http:"&&["127.0.0.1","localhost","[::1]"].includes(parsed.hostname)))throw Error("Invalid transport");
  const request=new FetchRequest(url);request.timeout=12000;
  return new JsonRpcProvider(request,8453,{staticNetwork:true,cacheTimeout:-1,batchMaxCount:1});
}
export async function runMainnetPreparation(args=process.argv.slice(2),env=process.env){
  let provider;
  try{
    const [mode,inputFile,outputFile,hashesFile]=args;
    if(!["prepare","verify"].includes(mode)||!inputFile||!outputFile||(mode==="verify"?!hashesFile:hashesFile)||args.length>4||!env.BASE_RPC_URL)throw Error("Missing arguments");
    const input=await jsonFile(inputFile,mode==="prepare"?16384:4194304);
    // Release output must describe committed source; all runtime output stays in ignored/private storage.
    if(execFileSync("git",["status","--porcelain","--untracked-files=normal"],{cwd:root,encoding:"utf8"}).trim())throw Error("Uncommitted source");
    const revision=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8"}).trim();
    const lockDigest=createHash("sha256").update(await fs.readFile(new URL("../package-lock.json",import.meta.url))).digest("hex");
    const manifest=await jsonFile(new URL("../config/base-mainnet.json",import.meta.url),65536),build=compileBuild();
    provider=rpcProvider(env.BASE_RPC_URL);
    const report=mode==="prepare"?{...await prepareFoundation({provider,request:input,build,manifest}),sourceRevision:revision,dependencyLockSha256:lockDigest}
      :await verifyFoundation({provider,plan:input.plan,transactionHashes:await jsonFile(hashesFile,16384),build,manifest});
    // Exclusive creation avoids replacing a reviewed plan or receipt report. No RPC URL/key is serialized.
    await fs.writeFile(outputFile,JSON.stringify(report,null,2)+"\n",{flag:"wx",mode:0o600});
    return {status:mode==="prepare"?"unsigned_foundation_prepared":"foundation_verified",planDigest:mode==="prepare"?report.plan.planDigest:report.planDigest,
      releaseApproved:false,tradingActivationIncluded:false};
  }catch{return {status:"failed",releaseApproved:false,message:"Mainnet preparation failed. Check arguments, clean committed source, private input, RPC state and reviewed deployment bindings. Existing output files are never overwritten."};}
  finally{provider?.destroy();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const report=await runMainnetPreparation();process.stdout.write(JSON.stringify(report,null,2)+"\n");if(report.status==="failed")process.exitCode=1;
}
