// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAerodromeV2Router, ISlipstreamRouter, UniswapV4Types} from "../../contracts/interfaces/IDexRouters.sol";

contract MockDexFactory {
    mapping(bytes32 => address) private _pools;
    function setPool(address a, address b, uint256 discriminator, bool enabled) external {
        _pools[_key(a, b, discriminator)] = enabled ? address(this) : address(0);
    }
    function getPool(address a, address b, bool stable) external view returns (address) {
        return _pools[_key(a, b, stable ? 1 : 0)];
    }
    function getPool(address a, address b, int24 spacing) external view returns (address) {
        return _pools[_key(a, b, uint24(spacing))];
    }
    function _key(address a, address b, uint256 discriminator) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a,b,discriminator)) : keccak256(abi.encode(b,a,discriminator));
    }
}

contract MockPermit2 {
    using SafeERC20 for IERC20;
    struct Allowance { uint160 amount; uint48 expiration; uint48 nonce; }
    mapping(address => mapping(address => mapping(address => Allowance))) public allowance;
    error InvalidAllowance();
    function approve(address token, address spender, uint160 amount, uint48 expiration) external {
        Allowance storage value = allowance[msg.sender][token][spender];
        value.amount = amount;
        // Permit2 treats zero expiration as the current timestamp.
        value.expiration = expiration == 0 ? uint48(block.timestamp) : expiration;
    }
    function transferFrom(address from, address to, uint160 amount, address token) external {
        Allowance storage value = allowance[from][token][msg.sender];
        if (value.expiration < block.timestamp || value.amount < amount) revert InvalidAllowance();
        value.amount -= amount;
        IERC20(token).safeTransferFrom(from,to,amount);
    }
}

/// @dev Decodes the actual router ABIs. Never registered in a production deployment.
contract MockDexRouter {
    using SafeERC20 for IERC20;
    enum Mode { Normal, UnderSpend, OverSpend, UnderDeliver, WrongRecipient, RevertSwap, Reenter }
    Mode public mode;
    uint256 public outputAmount = 100;
    address public immutable defaultFactory;
    address public immutable factory;
    address public immutable poolManager;
    MockPermit2 public immutable permit2;
    bytes public lastPath;
    bytes public lastCommands;
    bytes public lastActions;
    uint256 public lastDeadline;
    uint256 public lastMinHopPrice;
    bool public lastZeroForOne;
    bytes public lastHookData;
    bool public reentrySucceeded;
    bytes public callback;
    error RouterFailure();

    constructor(address poolFactory, MockPermit2 allowanceTransfer) {
        defaultFactory = poolFactory;
        factory = poolFactory;
        poolManager = poolFactory;
        permit2 = allowanceTransfer;
    }

    function configure(Mode value, uint256 output, bytes calldata reentry) external {
        mode = value;
        outputAmount = output;
        callback = reentry;
    }

    function getAmountsOut(uint256 amountIn, IAerodromeV2Router.Route[] calldata routes) external view returns (uint256[] memory amounts) {
        if (mode == Mode.RevertSwap) revert RouterFailure();
        amounts = new uint256[](routes.length + 1);
        amounts[0] = amountIn;
        amounts[routes.length] = outputAmount;
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256, IAerodromeV2Router.Route[] calldata routes, address to, uint256 deadline)
        external returns (uint256[] memory amounts)
    {
        require(deadline >= block.timestamp);
        lastDeadline = deadline;
        lastPath = abi.encode(routes);
        _swap(routes[0].from, routes[routes.length-1].to, amountIn, to, false);
        amounts = new uint256[](routes.length+1);
        amounts[0] = amountIn;
        amounts[routes.length] = outputAmount;
    }

    function exactInput(ISlipstreamRouter.ExactInputParams calldata params) external payable returns (uint256) {
        require(params.deadline >= block.timestamp);
        lastDeadline = params.deadline;
        lastPath = params.path;
        bytes memory path = params.path;
        address tokenIn;
        address tokenOut;
        assembly ("memory-safe") {
            tokenIn := shr(96, mload(add(path,32)))
            tokenOut := shr(96, mload(add(add(path,32), sub(mload(path),20))))
        }
        _swap(tokenIn, tokenOut, params.amountIn, params.recipient, false);
        return outputAmount;
    }

    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable {
        require(deadline >= block.timestamp && keccak256(commands) == keccak256(hex"10") && inputs.length == 1);
        lastDeadline = deadline;
        lastCommands = commands;
        (bytes memory actions, bytes[] memory params) = abi.decode(inputs[0],(bytes,bytes[]));
        require(keccak256(actions) == keccak256(hex"060c0f") && params.length == 3);
        lastActions = actions;
        UniswapV4Types.ExactInputSingleParams memory p = abi.decode(params[0],(UniswapV4Types.ExactInputSingleParams));
        (address tokenIn, uint256 amountIn) = abi.decode(params[1],(address,uint256));
        (address tokenOut, uint256 minAmountOut) = abi.decode(params[2],(address,uint256));
        require(amountIn == p.amountIn && minAmountOut == p.amountOutMinimum);
        require(tokenIn == (p.zeroForOne ? p.poolKey.currency0 : p.poolKey.currency1));
        require(tokenOut == (p.zeroForOne ? p.poolKey.currency1 : p.poolKey.currency0));
        lastMinHopPrice = p.minHopPriceX36;
        lastZeroForOne = p.zeroForOne;
        lastHookData = p.hookData;
        _swap(tokenIn,tokenOut,amountIn,msg.sender,true);
    }

    function _swap(address tokenIn, address tokenOut, uint256 amountIn, address to, bool usePermit2) private {
        if (mode == Mode.RevertSwap) revert RouterFailure();
        uint256 spend = mode == Mode.UnderSpend ? amountIn-1 : mode == Mode.OverSpend ? amountIn+1 : amountIn;
        if (usePermit2) permit2.transferFrom(msg.sender,address(this),uint160(spend),tokenIn);
        else IERC20(tokenIn).safeTransferFrom(msg.sender,address(this),spend);
        if (mode == Mode.Reenter) (reentrySucceeded,) = msg.sender.call(callback);
        IERC20(tokenOut).safeTransfer(mode == Mode.WrongRecipient ? address(1) : to, mode == Mode.UnderDeliver ? 1 : outputAmount);
    }
}
