// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {MockUSDC} from "../../src/MockUSDC.sol";

/// @dev TEST ONLY. Mimics USDC's issuer blocklist: transfers to or from a blocked address revert.
///      `gasHog` makes every transfer burn all the gas it is given, to test out-of-gas handling.
contract BlocklistUSDC is MockUSDC {
    mapping(address => bool) public blocked;
    bool public gasHog;

    error Blocklisted(address account);

    function setBlocked(address account, bool isBlocked) external {
        blocked[account] = isBlocked;
    }

    function setGasHog(bool on) external {
        gasHog = on;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (blocked[from]) revert Blocklisted(from);
        if (blocked[to]) revert Blocklisted(to);
        if (gasHog && from != address(0)) {
            while (true) {} // consume everything forwarded to this call
        }
        super._update(from, to, value);
    }
}
