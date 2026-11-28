// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BaseSwapAdapter} from "./BaseSwapAdapter.sol";
import {IAerodromeV2Factory, IAerodromeV2Router} from "../interfaces/IDexRouters.sol";

/// @notice Aerodrome classic pools; at most three approved, contiguous, acyclic hops.
contract AerodromeV2Adapter is BaseSwapAdapter {
    using SafeERC20 for IERC20;
    address public immutable factory;
    mapping(bytes32 => bool) public allowedPools;

    event PoolAllowed(bytes32 indexed poolId, address indexed pool, bool allowed);

    constructor(address administrator, address swapRouter, address poolFactory) BaseSwapAdapter(administrator, swapRouter) {
        if (poolFactory.code.length == 0) revert InvalidContract(poolFactory);
        if (IAerodromeV2Router(swapRouter).defaultFactory() != poolFactory) revert InvalidRoute();
        factory = poolFactory;
    }

    function poolId(address tokenA, address tokenB, bool stable) public pure returns (bytes32) {
        (address token0, address token1) = _sort(tokenA, tokenB);
        return keccak256(abi.encode(token0, token1, stable));
    }

    function setPoolAllowed(address tokenA, address tokenB, bool stable, bool allowed) external onlyOwner {
        bytes32 id = poolId(tokenA, tokenB, stable);
        address pool = IAerodromeV2Factory(factory).getPool(tokenA, tokenB, stable);
        if (allowed && (tokenA.code.length == 0 || tokenB.code.length == 0 || pool.code.length == 0)) revert PoolNotFound();
        allowedPools[id] = allowed;
        emit PoolAllowed(id, pool, allowed);
    }

    /// @dev data = abi.encode(uint256 deadline, IAerodromeV2Router.Route[] routes).
    function _validate(address tokenIn, address tokenOut, bytes calldata data) internal view override returns (uint256 deadline) {
        IAerodromeV2Router.Route[] memory routes;
        (deadline, routes) = abi.decode(data, (uint256, IAerodromeV2Router.Route[]));
        if (routes.length == 0 || routes.length > MAX_HOPS) revert InvalidRoute();
        address current = tokenIn;
        for (uint256 i; i < routes.length; ++i) {
            IAerodromeV2Router.Route memory route = routes[i];
            if (route.from != current || route.factory != factory || route.to.code.length == 0) revert InvalidRoute();
            if (route.to == tokenIn) revert InvalidRoute();
            for (uint256 j; j < i; ++j) if (route.to == routes[j].to) revert InvalidRoute();
            bytes32 id = poolId(route.from, route.to, route.stable);
            if (!allowedPools[id]) revert PoolNotAllowed(id);
            current = route.to;
        }
        if (current != tokenOut) revert InvalidRoute();
    }

    function _execute(address tokenIn, address, uint256 amountIn, uint256 minAmountOut, uint256 deadline, bytes calldata data)
        internal override
    {
        (, IAerodromeV2Router.Route[] memory routes) = abi.decode(data, (uint256, IAerodromeV2Router.Route[]));
        IERC20(tokenIn).forceApprove(router, amountIn);
        IAerodromeV2Router(router).swapExactTokensForTokens(amountIn, minAmountOut, routes, address(this), deadline);
        IERC20(tokenIn).forceApprove(router, 0);
    }
}
