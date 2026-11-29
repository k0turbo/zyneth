import {AbiCoder, Interface, solidityPacked, ZeroAddress, getAddress, keccak256} from "ethers";
import {requireExecution} from "./errors.mjs";

export const coder = AbiCoder.defaultAbiCoder();
export const poolType = "tuple(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)";
export const classicRouteType = "tuple(address from,address to,bool stable,address factory)[]";
export const hopType = "tuple(address tokenOut,int24 tickSpacing)[]";
export const vaultInterface = new Interface([
  "function owner() view returns(address)", "function registry() view returns(address)", "function nonce() view returns(uint256)",
  "function closed() view returns(bool)", "function tokens() view returns(address[5])",
  "function feeRecipient() view returns(address)", "function TRADE_FEE_BPS() view returns(uint256)",
  "function execute(address[5],uint8,uint256,tuple(address adapter,address tokenIn,address tokenOut,uint256 amountIn,uint256 minAmountOut,bytes data)[],uint256,uint256)",
  "function liquidate(tuple(address adapter,address tokenIn,address tokenOut,uint256 amountIn,uint256 minAmountOut,bytes data)[],uint256,uint256)",
  "event Liquidated(uint256 indexed nonce,address indexed recipient,uint256 usdcReturned)",
]);
export const tokenInterface = new Interface([
  "function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)", "function approve(address,uint256) returns(bool)",
]);
export const registryInterface = new Interface([
  "function usdc() view returns(address)", "function executionPaused() view returns(bool)", "function adapters(address) view returns(bool)",
  "function validateBasket(address[5],uint8) view",
]);
export const factoryInterface = new Interface(["function registry() view returns(address)", "function isVault(address) view returns(bool)", "function feeRecipient() view returns(address)"]);
export const adapterInterface = new Interface([
  "function router() view returns(address)", "function factory() view returns(address)", "function poolManager() view returns(address)",
  "function permit2() view returns(address)", "function allowedPools(bytes32) view returns(bool)",
]);
export const quoteInterfaces = {
  classic: new Interface([`function getAmountsOut(uint256,${classicRouteType}) view returns(uint256[])`]),
  slipstream: new Interface(["function quoteExactInput(bytes,uint256) returns(uint256 amountOut,uint160[],uint32[],uint256 gasEstimate)", "function factory() view returns(address)"]),
  v4: new Interface([`function quoteExactInputSingle(tuple(${poolType} poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData)) returns(uint256 amountOut,uint256 gasEstimate)`, "function poolManager() view returns(address)"]),
};

export function buildCatalog(config) {
  const assets = new Map(config.assets.map(asset => [asset.id, asset]));
  const byAddress = new Map(config.assets.map(asset => [asset.address.toLowerCase(), asset]));
  requireExecution(assets.size === config.assets.length && byAddress.size === assets.size, "INVALID_CONFIG", "Asset identifiers and addresses must be unique", 500);
  const cash = byAddress.get(config.usdc.toLowerCase());
  requireExecution(cash, "INVALID_CONFIG", "Settlement token must be in the catalog", 500);
  const adapters = new Map(config.adapters.map(value => [value.id, value]));
  requireExecution(adapters.size === config.adapters.length, "INVALID_CONFIG", "Adapter identifiers must be unique", 500);
  const routes = new Map();
  for (const candidate of config.routes) {
    const adapter = adapters.get(candidate.adapterId);
    const tokens = candidate.tokens.map(id => assets.get(id)?.address);
    requireExecution(adapter && tokens.every(Boolean) && new Set(tokens).size === tokens.length && !routes.has(candidate.id), "INVALID_CONFIG", "Invalid route catalog", 500);
    const route = {...candidate, adapter, addresses: tokens};
    if (adapter.kind === "classic") requireExecution(candidate.stable?.length === tokens.length - 1 && !candidate.tickSpacing && !candidate.poolKey && candidate.hookData === "0x", "INVALID_CONFIG", "Invalid classic route", 500);
    if (adapter.kind === "slipstream") requireExecution(candidate.tickSpacing?.length === tokens.length - 1 && !candidate.stable && !candidate.poolKey && candidate.hookData === "0x", "INVALID_CONFIG", "Invalid Slipstream route", 500);
    if (adapter.kind === "v4") {
      const key = candidate.poolKey;
      requireExecution(tokens.length === 2 && key && !candidate.stable && !candidate.tickSpacing
        && BigInt(key.currency0) < BigInt(key.currency1) && tokens.every(token => [key.currency0.toLowerCase(), key.currency1.toLowerCase()].includes(token.toLowerCase()))
        && (key.fee <= 1000000 || (key.fee === 0x800000 && key.hooks !== ZeroAddress))
        && (key.hooks !== ZeroAddress || candidate.hookData === "0x"), "INVALID_CONFIG", "Invalid v4 pool key", 500);
    }
    routes.set(route.id, route);
  }
  const gasRoute = routes.get(config.gasRouteId);
  requireExecution(gasRoute && gasRoute.addresses[0].toLowerCase() === "0x4200000000000000000000000000000000000006"
    && gasRoute.addresses.at(-1).toLowerCase() === config.usdc.toLowerCase(), "INVALID_CONFIG", "Gas reference must quote canonical WETH into settlement USDC", 500);
  return {assets, byAddress, cash, adapters, routes, gasRoute};
}

export function classicHops(route) {
  return route.addresses.slice(1).map((token, i) => ({from: route.addresses[i], to: token, stable: route.stable[i], factory: route.adapter.factory.address}));
}
export function slipstreamPath(route) {
  const types = ["address"], values = [route.addresses[0]];
  for (let i = 1; i < route.addresses.length; i++) { types.push("int24", "address"); values.push(route.tickSpacing[i - 1], route.addresses[i]); }
  return solidityPacked(types, values);
}
export function poolIds(route) {
  if (route.adapter.kind === "v4") return [keccak256(coder.encode([poolType], [route.poolKey]))];
  return route.addresses.slice(1).map((token, i) => {
    const pair = [route.addresses[i], token].sort((a,b) => BigInt(a) < BigInt(b) ? -1 : 1);
    return keccak256(coder.encode(["address", "address", route.adapter.kind === "classic" ? "bool" : "int24"], [...pair, route.adapter.kind === "classic" ? route.stable[i] : route.tickSpacing[i]]));
  });
}
export function encodeRoute(route, deadline) {
  if (route.adapter.kind === "classic") return coder.encode(["uint256", classicRouteType], [deadline, classicHops(route)]);
  if (route.adapter.kind === "slipstream") return coder.encode(["uint256", hopType], [deadline, route.addresses.slice(1).map((tokenOut,i) => ({tokenOut, tickSpacing:route.tickSpacing[i]}))]);
  return coder.encode([poolType, "uint256", "uint256", "bytes"], [route.poolKey, deadline, 0n, route.hookData]);
}
export const sameAddress = (a,b) => getAddress(a) === getAddress(b);
