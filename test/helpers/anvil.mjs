import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

/// Start an isolated local-only EVM on an OS-assigned port. No remote RPC is used.
export async function startAnvil() {
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  const binaryName = process.platform === "win32" ? "anvil.exe" : "anvil";
  const binary = require.resolve(`@foundry-rs/anvil-${process.platform}-${architecture}/bin/${binaryName}`);
  const child = spawn(binary, ["--host", "127.0.0.1", "--port", "0", "--chain-id", "8453", "--hardfork", "cancun"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let transcript = "";
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Anvil did not start: ${transcript}`)), 15000);
      const consume = (chunk) => {
        transcript += chunk.toString();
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
