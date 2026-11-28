// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ZynethAssetRegistry} from "./ZynethAssetRegistry.sol";
import {IZynethSwapAdapter} from "./interfaces/IZynethSwapAdapter.sol";

/// @notice Individually owned, non-upgradeable five-constituent portfolio.
/// @dev No shares, pooled custody, NAV oracle, or discretionary agent authority.
/// USDC is settlement cash, outside the five constituents. Donations cannot be prevented.
contract ZynethPortfolioVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Trade {
        address adapter;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minAmountOut;
        bytes data;
    }

    uint256 public constant MAX_TRADES = 20;
    address public immutable owner;
    ZynethAssetRegistry public immutable registry;
    IERC20 public immutable usdc;
    ZynethAssetRegistry.InvestmentStyle public style;
    address[5] private _tokens;
    uint256 public nonce;
    bool public invested;
    bool public closed;

    error Unauthorized();
    error InvalidOwner();
    error InvalidRegistry();
    error VaultClosed();
    error ExecutionPaused();
    error InvalidNonce();
    error Expired();
    error InvalidTrade();
    error AdapterDisabled(address adapter);
    error InvalidToken(address token);
    error UnexpectedInputAmount();
    error InsufficientOutput();
    error EmptyConstituent(address token);
    error UnsoldConstituent(address token);

    event Executed(uint256 indexed nonce, ZynethAssetRegistry.InvestmentStyle style, address[5] tokens, uint256 depositAmount);
    event SwapExecuted(address indexed adapter, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut);
    event Closed();
    event Withdrawn(address indexed token, uint256 amount);

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    constructor(
        address initialOwner,
        ZynethAssetRegistry assetRegistry,
        address[5] memory initialTokens,
        ZynethAssetRegistry.InvestmentStyle initialStyle
    ) {
        if (initialOwner == address(0)) revert InvalidOwner();
        if (address(assetRegistry).code.length == 0) revert InvalidRegistry();
        assetRegistry.validateBasket(initialTokens, initialStyle);
        owner = initialOwner;
        registry = assetRegistry;
        usdc = IERC20(assetRegistry.usdc());
        _tokens = initialTokens;
        style = initialStyle;
    }

    function tokens() external view returns (address[5] memory) {
        return _tokens;
    }

    /// @notice Atomically fund, purchase, top up, replace constituents, or change style.
    /// @dev The owner signs the complete trade plan, including amounts and minimum outputs.
    /// A failed leg reverts the whole operation. No token-value/weight guarantee is made.
    function execute(
        address[5] calldata nextTokens,
        ZynethAssetRegistry.InvestmentStyle nextStyle,
        uint256 depositAmount,
        Trade[] calldata trades,
        uint256 expectedNonce,
        uint256 deadline
    ) external onlyOwner nonReentrant {
        if (closed) revert VaultClosed();
        if (registry.executionPaused()) revert ExecutionPaused();
        if (expectedNonce != nonce) revert InvalidNonce();
        if (block.timestamp > deadline) revert Expired();
        if (trades.length == 0 || trades.length > MAX_TRADES) revert InvalidTrade();
        registry.validateBasket(nextTokens, nextStyle);
        address[5] memory previousTokens = _tokens;
        uint256 executedNonce = nonce++;
        _tokens = nextTokens;
        style = nextStyle;

        if (depositAmount != 0) {
            uint256 cashBefore = usdc.balanceOf(address(this));
            usdc.safeTransferFrom(owner, address(this), depositAmount);
            if (usdc.balanceOf(address(this)) - cashBefore != depositAmount) revert UnexpectedInputAmount();
        }

        for (uint256 i; i < trades.length; ++i) {
            Trade calldata trade = trades[i];
            if (trade.tokenIn != address(usdc) && !_contains(previousTokens, trade.tokenIn)
                && !_contains(nextTokens, trade.tokenIn)) revert InvalidToken(trade.tokenIn);
            if (trade.tokenOut != address(usdc) && !_contains(nextTokens, trade.tokenOut)) {
                revert InvalidToken(trade.tokenOut);
            }
            _swap(trade);
        }

        for (uint256 i; i < 5; ++i) {
            if (IERC20(nextTokens[i]).balanceOf(address(this)) == 0) revert EmptyConstituent(nextTokens[i]);
            if (!_contains(nextTokens, previousTokens[i]) && IERC20(previousTokens[i]).balanceOf(address(this)) != 0) {
                revert UnsoldConstituent(previousTokens[i]);
            }
        }
        invested = true;
        emit Executed(executedNonce, nextStyle, nextTokens, depositAmount);
    }

    /// @notice Withdraw any ERC20 to the owner, without swaps or registry checks.
    /// @dev Withdrawing a constituent or USDC permanently closes trading. Other constituents
    /// can be withdrawn individually, even when another token is frozen or its transfer fails.
    function withdrawToken(address token, uint256 amount) external onlyOwner nonReentrant {
        if (token == address(usdc) || _contains(_tokens, token)) _close();
        IERC20(token).safeTransfer(owner, amount);
        emit Withdrawn(token, amount);
    }

    /// @notice Permanently stop trading without making external token calls.
    function close() external onlyOwner nonReentrant {
        _close();
    }

    /// @notice Recover native currency forced into this nonpayable vault.
    function withdrawNative() external onlyOwner nonReentrant {
        (bool success,) = payable(owner).call{value: address(this).balance}("");
        if (!success) revert InvalidOwner();
    }

    function _close() private {
        if (!closed) {
            closed = true;
            emit Closed();
        }
    }

    function _swap(Trade calldata trade) private {
        if (!registry.adapters(trade.adapter)) revert AdapterDisabled(trade.adapter);
        if (trade.tokenIn == trade.tokenOut || trade.amountIn == 0 || trade.minAmountOut == 0) revert InvalidTrade();
        IERC20 input = IERC20(trade.tokenIn);
        IERC20 output = IERC20(trade.tokenOut);
        uint256 inputBefore = input.balanceOf(address(this));
        uint256 outputBefore = output.balanceOf(address(this));
        input.forceApprove(trade.adapter, trade.amountIn);
        IZynethSwapAdapter(trade.adapter).swap(
            trade.tokenIn, trade.tokenOut, trade.amountIn, trade.minAmountOut, address(this), trade.data
        );
        input.forceApprove(trade.adapter, 0);
        uint256 inputAfter = input.balanceOf(address(this));
        uint256 outputAfter = output.balanceOf(address(this));
        if (inputAfter > inputBefore || inputBefore - inputAfter != trade.amountIn) revert UnexpectedInputAmount();
        if (outputAfter < outputBefore || outputAfter - outputBefore < trade.minAmountOut) revert InsufficientOutput();
        emit SwapExecuted(trade.adapter, trade.tokenIn, trade.tokenOut, trade.amountIn, outputAfter - outputBefore);
    }

    function _contains(address[5] memory basket, address token) private pure returns (bool) {
        for (uint256 i; i < 5; ++i) {
            if (basket[i] == token) return true;
        }
        return false;
    }
}
