// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

contract MockReferenceFeed {
    address public aggregator;
    uint8 public decimals = 8;
    string public description = "Synthetic token / USD";
    int256 public answer;
    uint256 public updatedAt;

    function setAggregator(address value) external { aggregator = value; }
    function setPrice(int256 value, uint256 timestamp) external { answer = value; updatedAt = timestamp; }
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, answer, updatedAt, updatedAt, 0);
    }
}
