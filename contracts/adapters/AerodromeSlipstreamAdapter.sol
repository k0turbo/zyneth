// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BaseSwapAdapter} from "./BaseSwapAdapter.sol";
import {ISlipstreamFactory, ISlipstreamRouter} from "../interfaces/IDexRouters.sol";

/// @notice Slipstream exact-input paths generated from at most three approved pool hops.
contract AerodromeSlipstreamAdapter is BaseSwapAdapter {
    using SafeERC20 for IERC20;
    struct Hop { address tokenOut; int24 tickSpacing; }

    address public immutable factory;
    mapping(bytes32 => bool) public allowedPools;
    event PoolAllowed(bytes32 indexed poolId, address indexed pool, bool allowed);

    constructor(address administrator, address swapRouter, address poolFactory) BaseSwapAdapter(administrator, swapRouter) {
        if (poolFactory.code.length == 0) revert InvalidContract(poolFactory);
        if (ISlipstreamRouter(swapRouter).factory() != poolFactory) revert InvalidRoute();
        factory = poolFactory;
    }

    function poolId(address tokenA, address tokenB, int24 tickSpacing) public pure returns (bytes32) {
        (address token0, address token1) = _sort(tokenA, tokenB);
        if (tickSpacing <= 0 || tickSpacing > type(int16).max) revert InvalidRoute();
        return keccak256(abi.encode(token0, token1, tickSpacing));
    }

    function setPoolAllowed(address tokenA, address tokenB, int24 tickSpacing, bool allowed) external onlyOwner {
        bytes32 id = poolId(tokenA, tokenB, tickSpacing);
        address pool = ISlipstreamFactory(factory).getPool(tokenA, tokenB, tickSpacing);
        if (allowed && (tokenA.code.length == 0 || tokenB.code.length == 0 || pool.code.length == 0)) revert PoolNotFound();
        allowedPools[id] = allowed;
        emit PoolAllowed(id, pool, allowed);
    }

    /// @dev data = abi.encode(uint256 deadline, Hop[] hops); input is implicit in swap().
    function _validate(address tokenIn, address tokenOut, bytes calldata data) internal view override returns (uint256 deadline) {
        Hop[] memory hops;
        (deadline, hops) = abi.decode(data, (uint256, Hop[]));
        if (hops.length == 0 || hops.length > MAX_HOPS) revert InvalidRoute();
        address current = tokenIn;
        for (uint256 i; i < hops.length; ++i) {
            Hop memory hop = hops[i];
            if (hop.tokenOut.code.length == 0 || hop.tokenOut == tokenIn) revert InvalidRoute();
            for (uint256 j; j < i; ++j) if (hop.tokenOut == hops[j].tokenOut) revert InvalidRoute();
            bytes32 id = poolId(current, hop.tokenOut, hop.tickSpacing);
            if (!allowedPools[id]) revert PoolNotAllowed(id);
            current = hop.tokenOut;
        }
        if (current != tokenOut) revert InvalidRoute();
    }

    function _execute(address tokenIn, address, uint256 amountIn, uint256 minAmountOut, uint256 deadline, bytes calldata data)
        internal override
    {
        (, Hop[] memory hops) = abi.decode(data, (uint256, Hop[]));
        bytes memory path = abi.encodePacked(tokenIn);
        for (uint256 i; i < hops.length; ++i) path = bytes.concat(path, abi.encodePacked(hops[i].tickSpacing, hops[i].tokenOut));
        IERC20(tokenIn).forceApprove(router, amountIn);
        ISlipstreamRouter(router).exactInput(ISlipstreamRouter.ExactInputParams(path, address(this), deadline, amountIn, minAmountOut));
        IERC20(tokenIn).forceApprove(router, 0);
    }
}
