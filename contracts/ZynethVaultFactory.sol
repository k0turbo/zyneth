// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {ZynethAssetRegistry} from "./ZynethAssetRegistry.sol";
import {ZynethPortfolioVault} from "./ZynethPortfolioVault.sol";

/// @notice Deploys full, immutable vault instances. The factory has no custody powers.
contract ZynethVaultFactory {
    ZynethAssetRegistry public immutable registry;
    mapping(address => bool) public isVault;
    mapping(address => address[]) private _vaults;

    error InvalidRegistry();

    event VaultCreated(address indexed owner, address indexed vault, ZynethAssetRegistry.InvestmentStyle style, address[5] tokens);

    constructor(ZynethAssetRegistry assetRegistry) {
        if (address(assetRegistry).code.length == 0) revert InvalidRegistry();
        registry = assetRegistry;
    }

    function createVault(address[5] calldata tokens, ZynethAssetRegistry.InvestmentStyle style)
        external returns (address vault)
    {
        vault = address(new ZynethPortfolioVault(msg.sender, registry, tokens, style));
        isVault[vault] = true;
        _vaults[msg.sender].push(vault);
        emit VaultCreated(msg.sender, vault, style, tokens);
    }

    function vaultCount(address account) external view returns (uint256) {
        return _vaults[account].length;
    }

    function vaultAt(address account, uint256 index) external view returns (address) {
        return _vaults[account][index];
    }
}
