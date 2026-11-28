import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

/// Start an isolated EVM. Remote reads occur only when an explicit fork URL is supplied.
export async function startAnvil({ forkUrl, forkBlockNumber, binaryPath, nativeBase = false } = {}) {
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  const binaryName = process.platform === "win32" ? "anvil.exe" : "anvil";
  const binary = binaryPath ?? require.resolve(`@foundry-rs/anvil-${process.platform}-${architecture}/bin/${binaryName}`);
  const args = ["--host", "127.0.0.1", "--port", "0", "--chain-id", "8453", "--hardfork", "cancun"];
  if (nativeBase) args.push("--base", "denim");
  if (forkUrl) {
    if (!Number.isSafeInteger(forkBlockNumber) || forkBlockNumber < 1) throw new Error("A pinned fork block is required");
    args.push("--fork-url", forkUrl, "--fork-block-number", String(forkBlockNumber), "--no-storage-caching");
  }
  const child = spawn(binary, args, {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let transcript = "";
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Anvil did not start: ${transcript}`)), forkUrl ? 45000 : 15000);
      const consume = (chunk) => {
        const safeText = forkUrl ? chunk.toString().split(forkUrl).join("<fork RPC>") : chunk.toString();
        transcript = (transcript + safeText).slice(-8192);
        const match = transcript.match(/Listening on (127\.0\.0\.1:\d+)/);
        if (match) { clearTimeout(timer); resolve(`http://${match[1]}`); }
      };
      child.stdout.on("data", consume);
      child.stderr.on("data", consume);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Anvil exited (${code}): ${transcript}`)); });
    });
    return { url, stop: () => child.kill() };
  } catch (error) {
    child.kill();
    throw error;
  }
}
