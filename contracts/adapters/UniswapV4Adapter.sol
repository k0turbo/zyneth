// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BaseSwapAdapter} from "./BaseSwapAdapter.sol";
import {IUniswapUniversalRouter, IPermit2AllowanceTransfer, UniswapV4Types} from "../interfaces/IDexRouters.sol";

/// @notice ERC20-only, single-hop swaps through Universal Router 2.1.2's v4 command.
/// @dev Full PoolKey allowlisting includes the hooks address. No arbitrary commands.
contract UniswapV4Adapter is BaseSwapAdapter {
    using SafeERC20 for IERC20;

    IPermit2AllowanceTransfer public immutable permit2;
    address public immutable poolManager;
    uint256 public constant MAX_HOOK_DATA = 2048;
    mapping(bytes32 => bool) public allowedPools;
    event PoolAllowed(bytes32 indexed poolId, UniswapV4Types.PoolKey key, bool allowed);

    constructor(address administrator, address swapRouter, address allowanceTransfer, address manager)
        BaseSwapAdapter(administrator, swapRouter)
    {
        if (allowanceTransfer.code.length == 0) revert InvalidContract(allowanceTransfer);
        if (manager.code.length == 0) revert InvalidContract(manager);
        if (IUniswapUniversalRouter(swapRouter).poolManager() != manager) revert InvalidRoute();
        permit2 = IPermit2AllowanceTransfer(allowanceTransfer);
        poolManager = manager;
    }

    function poolId(UniswapV4Types.PoolKey memory key) public pure returns (bytes32) {
        if (key.currency0 == address(0) || key.currency0 >= key.currency1 || key.tickSpacing <= 0
            || key.tickSpacing > type(int16).max || (key.fee > 1_000_000 && key.fee != 0x800000)) revert InvalidRoute();
        if (key.fee == 0x800000 && key.hooks == address(0)) revert InvalidRoute();
        return keccak256(abi.encode(key));
    }

    function setPoolAllowed(UniswapV4Types.PoolKey calldata key, bool allowed) external onlyOwner {
        bytes32 id = poolId(key);
        if (allowed && (key.currency0.code.length == 0 || key.currency1.code.length == 0
            || (key.hooks != address(0) && key.hooks.code.length == 0))) revert PoolNotFound();
        allowedPools[id] = allowed;
        emit PoolAllowed(id, key, allowed);
    }

    /// @dev data = abi.encode(PoolKey key, uint256 deadline, uint256 minHopPriceX36, bytes hookData).
    function _validate(address tokenIn, address tokenOut, bytes calldata data) internal view override returns (uint256 deadline) {
        (UniswapV4Types.PoolKey memory key, uint256 expiry,, bytes memory hookData) =
            abi.decode(data, (UniswapV4Types.PoolKey, uint256, uint256, bytes));
        bytes32 id = poolId(key);
        if (!allowedPools[id]) revert PoolNotAllowed(id);
        if (!((tokenIn == key.currency0 && tokenOut == key.currency1) || (tokenIn == key.currency1 && tokenOut == key.currency0))) {
            revert InvalidRoute();
        }
        if (hookData.length > MAX_HOOK_DATA || (key.hooks == address(0) && hookData.length != 0)) revert InvalidRoute();
        return expiry;
    }

    function _execute(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, uint256 deadline, bytes calldata data)
        internal override
    {
        if (amountIn > type(uint128).max || minAmountOut > type(uint128).max) revert InvalidSwap();
        (UniswapV4Types.PoolKey memory key,, uint256 minHopPriceX36, bytes memory hookData) =
            abi.decode(data, (UniswapV4Types.PoolKey, uint256, uint256, bytes));
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(UniswapV4Types.ExactInputSingleParams({
            poolKey: key, zeroForOne: tokenIn == key.currency0, amountIn: uint128(amountIn),
            amountOutMinimum: uint128(minAmountOut), minHopPriceX36: minHopPriceX36, hookData: hookData
        }));
        params[1] = abi.encode(tokenIn, amountIn);
        params[2] = abi.encode(tokenOut, minAmountOut);
        bytes[] memory inputs = new bytes[](1);
        // SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL. No allow-revert flag.
        inputs[0] = abi.encode(hex"060c0f", params);
        IERC20(tokenIn).forceApprove(address(permit2), amountIn);
        permit2.approve(tokenIn, router, uint160(amountIn), uint48(deadline));
        IUniswapUniversalRouter(router).execute(hex"10", inputs, deadline);
        permit2.approve(tokenIn, router, 0, 0);
        IERC20(tokenIn).forceApprove(address(permit2), 0);
    }
}
