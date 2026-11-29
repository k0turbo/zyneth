// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract MockERC20 is ERC20 {
    bool public frozen;
    uint256 public fee;
    mapping(address => bool) public blockedRecipients;

    error Frozen();
    error BlockedRecipient();

    constructor(string memory name) ERC20(name, name) {}

    function mint(address account, uint256 amount) external { _mint(account, amount); }
    function setFrozen(bool value) external { frozen = value; }
    function setFee(uint256 value) external { fee = value; }
    function setRecipientBlocked(address recipient, bool value) external { blockedRecipients[recipient] = value; }

    function _update(address from, address to, uint256 value) internal override {
        if (frozen) revert Frozen();
        if (blockedRecipients[to]) revert BlockedRecipient();
        if (from != address(0) && to != address(0) && fee != 0) {
            uint256 charge = value * fee / 10000;
            super._update(from, address(0), charge);
            super._update(from, to, value - charge);
        } else {
            super._update(from, to, value);
        }
    }
}

contract MockUSDC is MockERC20 {
    constructor() MockERC20("USDC") {}
    function decimals() public pure override returns (uint8) { return 6; }
}
