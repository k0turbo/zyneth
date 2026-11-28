// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

/// @dev Minimal ABI surfaces; provenance and version pins are in docs/DEX_INTEGRATION.md.
interface IAerodromeV2Factory {
    function getPool(address tokenA, address tokenB, bool stable) external view returns (address);
}

interface IAerodromeV2Router {
    struct Route { address from; address to; bool stable; address factory; }
    function defaultFactory() external view returns (address);
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, Route[] calldata routes, address to, uint256 deadline)
        external returns (uint256[] memory amounts);
}

interface ISlipstreamFactory {
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

interface ISlipstreamRouter {
    struct ExactInputParams { bytes path; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; }
    function factory() external view returns (address);
    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IPermit2AllowanceTransfer {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
    function allowance(address user, address token, address spender) external view returns (uint160 amount, uint48 expiration, uint48 nonce);
    function transferFrom(address from, address to, uint160 amount, address token) external;
}

interface IUniswapUniversalRouter {
    function poolManager() external view returns (address);
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

/// @dev ABI-equivalent to v4-core PoolKey and v4-periphery's 2.1.1+ swap parameters.
library UniswapV4Types {
    struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
    struct ExactInputSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amountIn;
        uint128 amountOutMinimum;
        uint256 minHopPriceX36;
        bytes hookData;
    }
}
