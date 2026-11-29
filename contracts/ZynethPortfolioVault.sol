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
    uint256 public constant TRADE_FEE_BPS = 50;
    uint256 private constant FEE_DENOMINATOR = 200; // 50 / 10000 = 1 / 200.
    address public immutable owner;
    ZynethAssetRegistry public immutable registry;
    IERC20 public immutable usdc;
    address public immutable feeRecipient;
    ZynethAssetRegistry.InvestmentStyle public style;
    address[5] private _tokens;
    uint256 public nonce;
    bool public invested;
    bool public closed;

    error Unauthorized();
    error InvalidOwner();
    error InvalidRegistry();
    error InvalidFeeRecipient();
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
    event TradeFeePaid(address indexed recipient, bool indexed buy, uint256 grossUsdc, uint256 feeUsdc);
    event Liquidated(uint256 indexed nonce, address indexed recipient, uint256 usdcReturned);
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
        ZynethAssetRegistry.InvestmentStyle initialStyle,
        address tradingFeeRecipient
    ) {
        if (initialOwner == address(0)) revert InvalidOwner();
        if (address(assetRegistry).code.length == 0) revert InvalidRegistry();
        if (tradingFeeRecipient == address(0) || tradingFeeRecipient == address(this)) revert InvalidFeeRecipient();
        assetRegistry.validateBasket(initialTokens, initialStyle);
        owner = initialOwner;
        registry = assetRegistry;
        usdc = IERC20(assetRegistry.usdc());
        feeRecipient = tradingFeeRecipient;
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

        // Separate buy/sell totals carry sub-micro-USDC rounding across legs in this execution.
        uint256[2] memory grossVolumes;
        for (uint256 i; i < trades.length; ++i) {
            Trade calldata trade = trades[i];
            if (trade.tokenIn != address(usdc) && !_contains(previousTokens, trade.tokenIn)
                && !_contains(nextTokens, trade.tokenIn)) revert InvalidToken(trade.tokenIn);
            if (trade.tokenOut != address(usdc) && !_contains(nextTokens, trade.tokenOut)) {
                revert InvalidToken(trade.tokenOut);
            }
            _swap(trade, grossVolumes);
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

    /// @notice Sell every configured holding, return all net USDC to the owner, and close.
    /// @dev Only USDC sales are allowed. Existing cash is returned without an additional fee.
    /// Any unsold holding or failed sale/transfer reverts everything, including all trading fees.
    function liquidate(Trade[] calldata trades, uint256 expectedNonce, uint256 deadline) external onlyOwner nonReentrant {
        if (closed) revert VaultClosed();
        if (registry.executionPaused()) revert ExecutionPaused();
        if (expectedNonce != nonce) revert InvalidNonce();
        if (block.timestamp > deadline) revert Expired();
        if (trades.length > MAX_TRADES) revert InvalidTrade();
        uint256 executedNonce = nonce++;
        uint256[2] memory grossVolumes;
        for (uint256 i; i < trades.length; ++i) {
            Trade calldata trade = trades[i];
            if (!_contains(_tokens, trade.tokenIn) || trade.tokenOut != address(usdc)) revert InvalidTrade();
            _swap(trade, grossVolumes);
        }
        for (uint256 i; i < 5; ++i) {
            if (IERC20(_tokens[i]).balanceOf(address(this)) != 0) revert UnsoldConstituent(_tokens[i]);
        }
        _close();
        uint256 cash = usdc.balanceOf(address(this));
        if (cash != 0) {
            uint256 ownerBefore = usdc.balanceOf(owner);
            usdc.safeTransfer(owner, cash);
            if (usdc.balanceOf(address(this)) != 0 || usdc.balanceOf(owner) - ownerBefore != cash) revert UnexpectedInputAmount();
        }
        emit Liquidated(executedNonce, owner, cash);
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

    /// @dev Buy amountIn includes the USDC fee. Sell minAmountOut is USDC after the fee.
    /// Fees are floor(total gross USDC / 200) on each side of this atomic execution.
    function _swap(Trade calldata trade, uint256[2] memory grossVolumes) private {
        if (!registry.adapters(trade.adapter)) revert AdapterDisabled(trade.adapter);
        if (trade.tokenIn == trade.tokenOut || trade.amountIn == 0 || trade.minAmountOut == 0) revert InvalidTrade();
        bool buy = trade.tokenIn == address(usdc);
        if (buy == (trade.tokenOut == address(usdc))) revert InvalidTrade();
        uint256 fee;
        uint256 swapAmount = trade.amountIn;
        uint256 swapMinimum = trade.minAmountOut;
        if (buy) {
            fee = (grossVolumes[0] + trade.amountIn) / FEE_DENOMINATOR - grossVolumes[0] / FEE_DENOMINATOR;
            grossVolumes[0] += trade.amountIn;
            swapAmount -= fee;
            if (swapAmount == 0) revert InvalidTrade();
        } else {
            // Smallest gross output that guarantees the signed net minimum, including the carry.
            swapMinimum += (trade.minAmountOut - 1 + grossVolumes[1] % FEE_DENOMINATOR) / (FEE_DENOMINATOR - 1);
        }
        uint256 amountOut = _adapterSwap(trade, swapAmount, swapMinimum);
        if (!buy) {
            fee = (grossVolumes[1] + amountOut) / FEE_DENOMINATOR - grossVolumes[1] / FEE_DENOMINATOR;
            grossVolumes[1] += amountOut;
            amountOut -= fee;
        }
        if (amountOut < trade.minAmountOut) revert InsufficientOutput();
        if (fee != 0) {
            uint256 beforeFee = usdc.balanceOf(address(this));
            uint256 recipientBefore = usdc.balanceOf(feeRecipient);
            usdc.safeTransfer(feeRecipient, fee);
            if (beforeFee - usdc.balanceOf(address(this)) != fee
                || usdc.balanceOf(feeRecipient) - recipientBefore != fee) revert UnexpectedInputAmount();
        }
        emit TradeFeePaid(feeRecipient, buy, buy ? trade.amountIn : amountOut + fee, fee);
        emit SwapExecuted(trade.adapter, trade.tokenIn, trade.tokenOut, trade.amountIn, amountOut);
    }

    function _adapterSwap(Trade calldata trade, uint256 amountIn, uint256 minAmountOut) private returns (uint256 amountOut) {
        IERC20 input = IERC20(trade.tokenIn);
        IERC20 output = IERC20(trade.tokenOut);
        uint256 inputBefore = input.balanceOf(address(this));
        uint256 outputBefore = output.balanceOf(address(this));
        input.forceApprove(trade.adapter, amountIn);
        IZynethSwapAdapter(trade.adapter).swap(trade.tokenIn, trade.tokenOut, amountIn, minAmountOut, address(this), trade.data);
        input.forceApprove(trade.adapter, 0);
        uint256 inputAfter = input.balanceOf(address(this));
        uint256 outputAfter = output.balanceOf(address(this));
        if (inputAfter > inputBefore || inputBefore - inputAfter != amountIn) revert UnexpectedInputAmount();
        if (outputAfter < outputBefore || outputAfter - outputBefore < minAmountOut) revert InsufficientOutput();
        return outputAfter - outputBefore;
    }

    function _contains(address[5] memory basket, address token) private pure returns (bool) {
        for (uint256 i; i < 5; ++i) {
            if (basket[i] == token) return true;
        }
        return false;
    }
}
