// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IZynethSwapAdapter} from "../interfaces/IZynethSwapAdapter.sol";

/// @notice Stateless exact-input execution boundary. Existing donations are never spent.
abstract contract BaseSwapAdapter is IZynethSwapAdapter, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    address public immutable router;
    uint256 public constant MAX_HOPS = 3;
    struct Balances { uint256 input; uint256 output; uint256 recipient; }

    error InvalidContract(address target);
    error InvalidSwap();
    error InvalidDeadline();
    error InvalidRoute();
    error PoolNotAllowed(bytes32 poolId);
    error PoolNotFound();
    error UnexpectedBalance();
    error InsufficientOutput();
    error RenunciationDisabled();

    event SwapCompleted(address indexed caller, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut);

    constructor(address administrator, address swapRouter) Ownable(administrator) {
        if (swapRouter.code.length == 0) revert InvalidContract(swapRouter);
        router = swapRouter;
    }

    /// @dev Outputs may only go to the caller. Vaults pass their own address as recipient.
    /// Direct users can also use the adapter, but can only spend their own approvals.
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, address recipient, bytes calldata data)
        external nonReentrant
    {
        if (recipient != msg.sender || recipient == address(this) || tokenIn == tokenOut
            || amountIn == 0 || minAmountOut == 0) revert InvalidSwap();
        if (tokenIn.code.length == 0) revert InvalidContract(tokenIn);
        if (tokenOut.code.length == 0) revert InvalidContract(tokenOut);
        uint256 deadline = _validate(tokenIn, tokenOut, data);
        if (deadline < block.timestamp || deadline > type(uint48).max) revert InvalidDeadline();

        Balances memory beforeSwap = Balances(
            IERC20(tokenIn).balanceOf(address(this)), IERC20(tokenOut).balanceOf(address(this)), IERC20(tokenOut).balanceOf(recipient)
        );
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        if (IERC20(tokenIn).balanceOf(address(this)) != beforeSwap.input + amountIn) revert UnexpectedBalance();

        _execute(tokenIn, tokenOut, amountIn, minAmountOut, deadline, data);
        uint256 amountOut = _finish(tokenIn, tokenOut, recipient, minAmountOut, beforeSwap);
        emit SwapCompleted(msg.sender, tokenIn, tokenOut, amountIn, amountOut);
    }

    function _finish(address tokenIn, address tokenOut, address recipient, uint256 minAmountOut, Balances memory beforeSwap)
        private returns (uint256)
    {
        IERC20 input = IERC20(tokenIn);
        IERC20 output = IERC20(tokenOut);
        if (input.balanceOf(address(this)) != beforeSwap.input) revert UnexpectedBalance();
        uint256 outputAfter = output.balanceOf(address(this));
        if (outputAfter < beforeSwap.output || outputAfter - beforeSwap.output < minAmountOut) revert InsufficientOutput();
        uint256 amountOut = outputAfter - beforeSwap.output;
        output.safeTransfer(recipient, amountOut);
        uint256 recipientAfter = output.balanceOf(recipient);
        if (recipientAfter < beforeSwap.recipient || recipientAfter - beforeSwap.recipient < minAmountOut) revert InsufficientOutput();
        if (output.balanceOf(address(this)) != beforeSwap.output || input.balanceOf(address(this)) != beforeSwap.input) {
            revert UnexpectedBalance();
        }
        return recipientAfter - beforeSwap.recipient;
    }

    function _validate(address tokenIn, address tokenOut, bytes calldata data) internal view virtual returns (uint256 deadline);
    function _execute(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, uint256 deadline, bytes calldata data)
        internal virtual;

    function _sort(address a, address b) internal pure returns (address token0, address token1) {
        if (a == address(0) || b == address(0) || a == b) revert InvalidRoute();
        return a < b ? (a, b) : (b, a);
    }

    function renounceOwnership() public pure override { revert RenunciationDisabled(); }
}
