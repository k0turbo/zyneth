// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IZynethSwapAdapter} from "../../contracts/interfaces/IZynethSwapAdapter.sol";

contract MockSwapAdapter is IZynethSwapAdapter {
    using SafeERC20 for IERC20;

    enum Mode { Normal, UnderSpend, OverSpend, RevertSwap, Reenter, WrongRecipient }
    Mode public mode;
    bool public reentrySucceeded;
    bytes public reentryData;
    address public wrongRecipient;

    error SwapFailed();

    function configure(Mode value, bytes calldata callback, address thief) external {
        mode = value;
        reentryData = callback;
        wrongRecipient = thief;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256, address recipient, bytes calldata data)
        external
    {
        if (mode == Mode.RevertSwap) revert SwapFailed();
        uint256 spend = amountIn;
        if (mode == Mode.UnderSpend) spend = amountIn - 1;
        if (mode == Mode.OverSpend) spend = amountIn + 1;
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), spend);
        if (mode == Mode.Reenter) {
            (reentrySucceeded,) = msg.sender.call(reentryData);
        }
        uint256 output = abi.decode(data, (uint256));
        IERC20(tokenOut).safeTransfer(mode == Mode.WrongRecipient ? wrongRecipient : recipient, output);
    }
}
