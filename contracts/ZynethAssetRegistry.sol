// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @notice Curated asset classifications and emergency execution controls.
/// @dev Classifications are immutable after registration. Risk tiers are curation labels,
/// not a guarantee of financial safety. Registry administration cannot move vault funds.
contract ZynethAssetRegistry is Ownable2Step {
    enum AssetKind { Crypto, TokenizedStock }
    enum RiskTier { Established, Speculative }
    enum InvestmentStyle { Safe, Volatile }

    struct Asset {
        AssetKind kind;
        RiskTier risk;
        bool registered;
        bool enabled;
    }

    address public immutable usdc;
    bool public executionPaused;
    mapping(address => Asset) public assets;
    mapping(address => bool) public adapters;

    error InvalidContract(address target);
    error InvalidAsset(address token);
    error AlreadyRegistered(address token);
    error InvalidComposition();
    error DuplicateAsset(address token);
    error StyleMismatch();
    error RenunciationDisabled();

    event AssetRegistered(address indexed token, AssetKind kind, RiskTier risk);
    event AssetEnabled(address indexed token, bool enabled);
    event AdapterEnabled(address indexed adapter, bool enabled);
    event ExecutionPaused(bool paused);

    constructor(address initialOwner, address settlementToken) Ownable(initialOwner) {
        if (settlementToken.code.length == 0) revert InvalidContract(settlementToken);
        usdc = settlementToken;
    }

    function registerAsset(address token, AssetKind kind, RiskTier risk) external onlyOwner {
        if (token == usdc || token.code.length == 0) revert InvalidAsset(token);
        if (assets[token].registered) revert AlreadyRegistered(token);
        assets[token] = Asset(kind, risk, true, true);
        emit AssetRegistered(token, kind, risk);
    }

    function setAssetEnabled(address token, bool enabled) external onlyOwner {
        if (!assets[token].registered) revert InvalidAsset(token);
        assets[token].enabled = enabled;
        emit AssetEnabled(token, enabled);
    }

    function setAdapterEnabled(address adapter, bool enabled) external onlyOwner {
        if (enabled && adapter.code.length == 0) revert InvalidContract(adapter);
        adapters[adapter] = enabled;
        emit AdapterEnabled(adapter, enabled);
    }

    function setExecutionPaused(bool paused) external onlyOwner {
        executionPaused = paused;
        emit ExecutionPaused(paused);
    }

    /// @notice Validate exactly three crypto assets and two stocks, in any order.
    /// Safe: all established. Volatile: at least one speculative constituent.
    function validateBasket(address[5] calldata tokens, InvestmentStyle style) external view {
        uint256 cryptoCount;
        uint256 speculativeCount;
        for (uint256 i; i < 5; ++i) {
            Asset memory asset = assets[tokens[i]];
            if (!asset.registered || !asset.enabled) revert InvalidAsset(tokens[i]);
            for (uint256 j; j < i; ++j) {
                if (tokens[j] == tokens[i]) revert DuplicateAsset(tokens[i]);
            }
            if (asset.kind == AssetKind.Crypto) ++cryptoCount;
            if (asset.risk == RiskTier.Speculative) ++speculativeCount;
        }
        if (cryptoCount != 3) revert InvalidComposition();
        if (style == InvestmentStyle.Safe && speculativeCount != 0) revert StyleMismatch();
        if (style == InvestmentStyle.Volatile && speculativeCount == 0) revert StyleMismatch();
    }

    /// @dev Retain an administrator capable of restoring emergency controls.
    function renounceOwnership() public pure override {
        revert RenunciationDisabled();
    }
}
