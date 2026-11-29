import fs from "node:fs/promises";
import {z} from "zod";
import {fingerprint} from "./policy.mjs";
import {requireExecution} from "../errors.mjs";

const id = z.string().regex(/^[A-Za-z0-9._-]{1,40}$/);
export const researchSchema = z.object({version:z.literal(1),assets:z.array(z.object({
  assetId:id,name:z.string().min(1).max(100),symbol:z.string().min(1).max(20),
  evidence:z.array(z.object({id,title:z.string().min(1).max(160),summary:z.string().min(1).max(1600),
    sourceUrl:z.url().max(2048).refine(value=>new URL(value).protocol==="https:" && !new URL(value).username && !new URL(value).password),
    asOf:z.iso.datetime(),expiresAt:z.iso.datetime()}).strict()).min(1).max(8),
}).strict()).min(5).max(64)}).strict();

export function parseResearch(raw, catalog) {
  const parsed = researchSchema.parse(raw), assets = new Set(), evidence = new Set();
  for (const asset of parsed.assets) {
    requireExecution(catalog.assets.has(asset.assetId) && asset.assetId !== catalog.cash.id && !assets.has(asset.assetId),
      "INVALID_RESEARCH", "Research assets must be unique reviewed catalog entries", 503);
    assets.add(asset.assetId);
    for (const item of asset.evidence) {
      requireExecution(!evidence.has(item.id) && Date.parse(item.expiresAt) > Date.parse(item.asOf)
        && Date.parse(item.expiresAt) - Date.parse(item.asOf) <= 7*86400000,
      "INVALID_RESEARCH", "Evidence identifiers and freshness windows are invalid", 503);
      evidence.add(item.id);
    }
  }
  return {...parsed, id:fingerprint(parsed)};
}

export async function loadResearch(filename, catalog) {
  const file = await fs.open(filename,"r");
  try {
    requireExecution((await file.stat()).size <= 524288, "INVALID_RESEARCH", "Research snapshot exceeds the size limit", 503);
    // Read at most limit+1 bytes even if another process grows or replaces the snapshot.
    const buffer = Buffer.alloc(524289); const {bytesRead} = await file.read(buffer,0,buffer.length,0);
    requireExecution(bytesRead <= 524288,"INVALID_RESEARCH","Research snapshot exceeds the size limit",503);
    return parseResearch(JSON.parse(buffer.subarray(0,bytesRead).toString("utf8")),catalog);
  } finally {await file.close();}
}

export function freshEvidence(asset, now = Date.now()) {
  return asset.evidence.filter(item => Date.parse(item.asOf) <= now + 5000 && Date.parse(item.expiresAt) > now);
}
