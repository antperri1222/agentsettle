// Parts of the escrow ABI that changed in version 8, as they were in versions 5 to 7. They let the tools keep reading
// and settling jobs on an earlier contract. Signatures differ, so a call meant for one version fails on the other.
import { agentEscrowAbi } from './artifacts.ts';

export const escrowV7Abi = [
  {
    "type": "function",
    "name": "createJobWithOptions",
    "inputs": [
      {
        "name": "provider",
        "type": "address"
      },
      {
        "name": "arbiter",
        "type": "address"
      },
      {
        "name": "milestones",
        "type": "uint256[]"
      },
      {
        "name": "deadline",
        "type": "uint64"
      },
      {
        "name": "termsHash",
        "type": "bytes32"
      },
      {
        "name": "clientRef",
        "type": "bytes32"
      },
      {
        "name": "options",
        "type": "tuple",
        "components": [
          {
            "name": "marketplace",
            "type": "address"
          },
          {
            "name": "commissionBps",
            "type": "uint16"
          },
          {
            "name": "requireApproval",
            "type": "bool"
          },
          {
            "name": "arbiterTimeout",
            "type": "uint32"
          },
          {
            "name": "timeoutProviderShareBps",
            "type": "uint16"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "id",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "createJobAsAgentWithOptions",
    "inputs": [
      {
        "name": "owner",
        "type": "address"
      },
      {
        "name": "provider",
        "type": "address"
      },
      {
        "name": "arbiter",
        "type": "address"
      },
      {
        "name": "milestones",
        "type": "uint256[]"
      },
      {
        "name": "deadline",
        "type": "uint64"
      },
      {
        "name": "termsHash",
        "type": "bytes32"
      },
      {
        "name": "clientRef",
        "type": "bytes32"
      },
      {
        "name": "options",
        "type": "tuple",
        "components": [
          {
            "name": "marketplace",
            "type": "address"
          },
          {
            "name": "commissionBps",
            "type": "uint16"
          },
          {
            "name": "requireApproval",
            "type": "bool"
          },
          {
            "name": "arbiterTimeout",
            "type": "uint32"
          },
          {
            "name": "timeoutProviderShareBps",
            "type": "uint16"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "id",
        "type": "uint256"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "getJobOptions",
    "inputs": [
      {
        "name": "id",
        "type": "uint256"
      }
    ],
    "outputs": [
      {
        "name": "o",
        "type": "tuple",
        "components": [
          {
            "name": "marketplace",
            "type": "address"
          },
          {
            "name": "commissionBps",
            "type": "uint16"
          },
          {
            "name": "requireApproval",
            "type": "bool"
          },
          {
            "name": "arbiterTimeout",
            "type": "uint32"
          },
          {
            "name": "timeoutProviderShareBps",
            "type": "uint16"
          }
        ]
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "quoteJobRuling",
    "inputs": [
      {
        "name": "id",
        "type": "uint256"
      },
      {
        "name": "providerShareBps",
        "type": "uint16"
      }
    ],
    "outputs": [
      {
        "name": "providerPayout",
        "type": "uint256"
      },
      {
        "name": "protocolFee",
        "type": "uint256"
      },
      {
        "name": "commission",
        "type": "uint256"
      },
      {
        "name": "buyerRefund",
        "type": "uint256"
      },
      {
        "name": "arbiterFee",
        "type": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "resolve",
    "inputs": [
      {
        "name": "id",
        "type": "uint256"
      },
      {
        "name": "providerShareBps",
        "type": "uint16"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "event",
    "name": "JobOptionsSet",
    "inputs": [
      {
        "name": "id",
        "type": "uint256",
        "indexed": true
      },
      {
        "name": "marketplace",
        "type": "address",
        "indexed": true
      },
      {
        "name": "commissionBps",
        "type": "uint16",
        "indexed": false
      },
      {
        "name": "requireApproval",
        "type": "bool",
        "indexed": false
      },
      {
        "name": "arbiterTimeout",
        "type": "uint32",
        "indexed": false
      },
      {
        "name": "timeoutProviderShareBps",
        "type": "uint16",
        "indexed": false
      }
    ],
    "anonymous": false
  }
] as const;

/** For reading history: every event of versions 5 and later. A changed event has a different topic, so they can't be mixed up. */
export const escrowEventsAbi = [...agentEscrowAbi, ...escrowV7Abi.filter((x) => x.type === 'event')] as const;
