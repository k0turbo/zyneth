// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {UniswapV4Types} from "../../contracts/interfaces/IDexRouters.sol";

interface ISeederPoolManager {
    struct ModifyLiquidityParams { int24 tickLower; int24 tickUpper; int256 liquidityDelta; bytes32 salt; }
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(UniswapV4Types.PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData)
        external returns (int256 callerDelta, int256 feesAccrued);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address recipient, uint256 amount) external;
}

/// @dev Fork-only helper funding test-token liquidity in the real deployed PoolManager.
contract V4LiquiditySeeder {
    using SafeERC20 for IERC20;
    ISeederPoolManager public immutable manager;
    constructor(ISeederPoolManager poolManager) { manager = poolManager; }
    function seed(UniswapV4Types.PoolKey calldata key, int256 liquidity) external {
        manager.unlock(abi.encode(key,liquidity));
    }
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(manager));
        (UniswapV4Types.PoolKey memory key, int256 liquidity) = abi.decode(data,(UniswapV4Types.PoolKey,int256));
        (int256 delta,) = manager.modifyLiquidity(key,ISeederPoolManager.ModifyLiquidityParams(-600,600,liquidity,bytes32(0)),"");
        _resolve(key.currency0,int128(delta >> 128));
        _resolve(key.currency1,int128(delta));
        return "";
    }
    function _resolve(address token, int128 delta) private {
        if (delta < 0) {
            uint256 amount = uint256(-int256(delta));
            manager.sync(token);
            IERC20(token).safeTransfer(address(manager),amount);
            require(manager.settle() == amount);
        } else if (delta > 0) manager.take(token,address(this),uint128(delta));
    }
}
