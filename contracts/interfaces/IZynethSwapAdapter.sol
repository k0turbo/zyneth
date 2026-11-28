// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

/// @notice Adapters must pull exactly amountIn and deliver output directly to recipient.
/// @dev Implementations must constrain routers, selectors, pool hooks, and recipients.
interface IZynethSwapAdapter {
    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 minAmountOut,
        address recipient,
        bytes calldata data
    ) external;
}
