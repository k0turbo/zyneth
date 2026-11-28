// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

contract MockGasPriceOracle {
    function getL1FeeUpperBound(uint256 size) external pure returns (uint256) { return size * 100; }
    function getOperatorFee(uint256 gasUsed) external pure returns (uint256) { return gasUsed * 2; }
}
