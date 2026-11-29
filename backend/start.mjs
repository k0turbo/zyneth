import fs from "node:fs";
import {FetchRequest, JsonRpcProvider} from "ethers";
import {configSchema} from "./schema.mjs";
import {buildCatalog} from "./routes.mjs";
import {BaseRpcChain} from "./chain.mjs";
import {ExecutionPlanner} from "./planner.mjs";
import {buildServer} from "./server.mjs";
import {requireProductionFeeRecipient} from "./trading-fees.mjs";

async function main() {
  const {BASE_RPC_URL, ZYNETH_EXECUTION_CONFIG, ZYNETH_SERVICE_TOKEN} = process.env;
  if (!BASE_RPC_URL || !ZYNETH_EXECUTION_CONFIG) throw Error("BASE_RPC_URL and ZYNETH_EXECUTION_CONFIG are required");
  const rpcUrl = new URL(BASE_RPC_URL);
  if (rpcUrl.protocol !== "https:" && !(rpcUrl.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(rpcUrl.hostname))) throw Error("RPC must use HTTPS or loopback HTTP");
  const config = configSchema.parse(JSON.parse(fs.readFileSync(ZYNETH_EXECUTION_CONFIG, "utf8")));
  if (config.usdc.toLowerCase() !== "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") throw Error("Production settlement must be native Base USDC");
  requireProductionFeeRecipient(config);
  const request = new FetchRequest(BASE_RPC_URL); request.timeout = 12000;
  const provider = new JsonRpcProvider(request, undefined, {cacheTimeout: -1, batchMaxCount: 1});
  const planner = new ExecutionPlanner(config, new BaseRpcChain(provider, config, buildCatalog(config)));
  const app = buildServer({planner, serviceToken: ZYNETH_SERVICE_TOKEN});
  const port = Number(process.env.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid PORT");
  app.addHook("onClose", async () => {provider.destroy();});
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { app.close().catch(() => {process.exitCode = 1;}); });
  await app.listen({host: "127.0.0.1", port});
  console.log(`Zyneth execution service listening on loopback port ${port}`);
}

main().catch(() => { console.error("Execution service startup failed. Check private runtime configuration and credentials."); process.exitCode = 1; });
