// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IZynethSwapAdapter} from "../../contracts/interfaces/IZynethSwapAdapter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev Both the owner and adapter to exercise reentrancy past the owner check.
contract ContractOwner is IZynethSwapAdapter {
    using SafeERC20 for IERC20;
    bytes public callback;
    bool public reentrySucceeded;

    function callTarget(address target, bytes calldata data) external returns (bytes memory) {
        (bool success, bytes memory result) = target.call(data);
        if (!success) assembly ("memory-safe") { revert(add(result, 32), mload(result)) }
        return result;
    }

    function setCallback(bytes calldata data) external { callback = data; }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256, address recipient, bytes calldata data)
        external
    {
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        (reentrySucceeded,) = msg.sender.call(callback);
        IERC20(tokenOut).safeTransfer(recipient, abi.decode(data, (uint256)));
    }
}
