import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import solc from "solc";

const root = fileURLToPath(new URL("../", import.meta.url));

function collect(directory, sources = {}) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const name = `${directory}/${entry.name}`;
    if (entry.isDirectory()) collect(name, sources);
    else if (entry.name.endsWith(".sol")) sources[name] = { content: fs.readFileSync(path.join(root, name), "utf8") };
  }
  return sources;
}

export function compileBuild({ includeTests = false } = {}) {
  const sources = collect("contracts");
  if (includeTests) collect("test/mocks", sources);
  const input = {
    language: "Solidity",
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
      outputSelection: { "*": { "": ["ast"], "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences", "metadata"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input), {
    import: (name) => {
      const filename = path.resolve(root, "node_modules", name);
      const modulesRoot = path.resolve(root, "node_modules") + path.sep;
      if (!filename.startsWith(modulesRoot)) return { error: `Invalid import ${name}` };
      try { const contents = fs.readFileSync(filename, "utf8"); sources[name] = {content: contents}; return { contents }; }
      catch { return { error: `Cannot resolve ${name}` }; }
    },
  }));
  const diagnostics = output.errors ?? [];
  if (diagnostics.length) throw new Error(diagnostics.map((error) => error.formattedMessage).join("\n"));
  for (const [source, contracts] of Object.entries(output.contracts)) {
    for (const [name, artifact] of Object.entries(contracts)) {
      const runtimeSize = artifact.evm.deployedBytecode.object.length / 2;
      const initSize = artifact.evm.bytecode.object.length / 2;
      if (runtimeSize > 24576 || initSize > 49152) throw new Error(`${name} exceeds EVM deployment size limits`);
    }
  }
  const immutableNames = {};
  function visit(value) {
    if (!value || typeof value !== "object") return;
    if (value.nodeType === "VariableDeclaration" && value.mutability === "immutable") immutableNames[value.id] = value.name;
    for (const child of Object.values(value)) if (Array.isArray(child)) child.forEach(visit); else if (child && typeof child === "object") visit(child);
  }
  for (const source of Object.values(output.sources)) visit(source.ast);
  return {contracts: output.contracts, input, compilerVersion: solc.version(), immutableNames};
}

export function compile(options) { return compileBuild(options).contracts; }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const contracts = compile();
  fs.mkdirSync(path.join(root, "artifacts"), { recursive: true });
  fs.writeFileSync(path.join(root, "artifacts/contracts.json"), JSON.stringify(contracts, null, 2) + "\n");
  for (const [source, definitions] of Object.entries(contracts)) {
    if (!source.startsWith("contracts/")) continue;
    for (const [name, artifact] of Object.entries(definitions)) {
      console.log(`${name}: ${artifact.evm.deployedBytecode.object.length / 2} bytes runtime`);
    }
  }
  console.log(`Compiled with ${solc.version()} (optimizer 200, Cancun).`);
}
