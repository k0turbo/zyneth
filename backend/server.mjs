import Fastify from "fastify";
import {createHash, timingSafeEqual} from "node:crypto";
import {ZodError} from "zod";
import {ExecutionError} from "./errors.mjs";

const digest = value => createHash("sha256").update(value).digest();

/// Private service boundary. The bearer token belongs to the trusted application server, never a browser.
export function buildServer({planner, serviceToken, maxConcurrent = 2, timeoutMs = 45000}) {
  if (typeof serviceToken !== "string" || Buffer.byteLength(serviceToken) < 32) throw Error("A service token of at least 32 bytes is required");
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || !Number.isInteger(timeoutMs) || timeoutMs < 1) throw Error("Invalid service limits");
  const secretHash = digest(serviceToken);
  const app = Fastify({logger: false, bodyLimit: 32768, requestTimeout: 15000, connectionTimeout: 15000, trustProxy: false});
  let active = 0;
  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (request.url === "/healthz" && request.method === "GET") return;
    const value = request.headers.authorization;
    if (typeof value !== "string" || !value.startsWith("Bearer ") || !timingSafeEqual(secretHash, digest(value.slice(7)))) {
      return reply.code(401).send({error: {code: "UNAUTHORIZED", message: "A valid service credential is required"}});
    }
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({error: {code: "INVALID_REQUEST", message: "Request does not match the execution schema"}});
    if (error instanceof ExecutionError) return reply.code(error.statusCode).send({error: {code: error.code, message: error.message}});
    if (error.statusCode === 413) return reply.code(413).send({error: {code: "BODY_TOO_LARGE", message: "Request body exceeds the limit"}});
    if (error.statusCode === 400 || error.statusCode === 415) return reply.code(error.statusCode).send({error: {code: "INVALID_REQUEST", message: "Expected a valid JSON body"}});
    // RPC errors can contain provider credentials, calldata, and internal infrastructure details.
    return reply.code(503).send({error: {code: "EXECUTION_UNAVAILABLE", message: "Execution preparation is unavailable; retry with a fresh request"}});
  });
  const prepare = method => async request => {
    if (active >= maxConcurrent) throw new ExecutionError("SERVICE_BUSY", "Execution capacity is busy; retry later", 429);
    active++;
    // A timeout does not release capacity while underlying RPC work is still running.
    const work = Promise.resolve().then(() => planner[method](request.body)).finally(() => {active--;});
    let timer;
    try {
      return await Promise.race([work, new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new ExecutionError("PREPARATION_TIMEOUT", "Preparation timed out; request a fresh plan", 504)), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  };
  app.get("/healthz", async () => ({status: "ok"}));
  app.post("/v1/baskets/prepare", prepare("prepareBasket"));
  app.post("/v1/plans/prepare", prepare("prepare"));
  app.post("/v1/liquidations/prepare", prepare("prepareLiquidation"));
  return app;
}
