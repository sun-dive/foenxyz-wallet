# src/foenxyzWalk.js

Proves a foenxyz egg or phoenix genuine by simplified payment verification, as the white paper describes it: an
unforged history, back from its outpoint, input by input, to the very first egg. Each step must be a spend that puts a
token where the covenant puts one, and each hatch's header must be its egg's own block (or a block lost beside it).
The first egg is proved in its block, and each hatch's egg's birth in the block whose header the hatch brought: each
Merkle proof must reach its block's root. His words: *"Why do we need the block root or header? That is only relavant if we think the block explorer is
lying."* · *"The only block header that is needed is the genesis tx where we check the header and prove the genesis tx
was in that block"*

Nothing between is taken on trust. Each transaction read must hash to its id, so each step is the transaction its
child spent. Anyone can write an output with the token's script, so no index is trusted: the walk is what tells a token
from a copy. Its answers come from whatever it is given (`deps`), so any block explorer or node can supply them. What it
does take from them is the first egg's proof and which block holds an egg's birth (`getBlockOf`).

`test/foenxyz-walk.mjs` replays a walk run once on mainnet and builds each cheat from those real transactions. The
recording is `test/foenxyz-walk-vectors.json` (local), made by `tools/gen-foenxyz-walk-vectors.mjs`.

## FOENXYZ_GENESIS

```ts
export const FOENXYZ_GENESIS = 'c5a2785d…d29735:0'
```

The first egg's outpoint, where every walk ends: the genesis egg, minted by the sun-dive wallet (design doc §4) as a
BRC-226 collection's second transaction, its collection `96926d1b…05d65f` (the template, the file, the storefront); an
egg of generation 1 whose replicas each pay 1 sat to its owner and 1 sat to their holder.

## FOENXYZ_COLLECTION

```ts
export const FOENXYZ_COLLECTION = '96926d1b…05d65f'
```

The genesis egg's collection, every egg's and phoenix's: the cover notes of eggs name it, as a BRC-226 copy's name its
own collection.

## TOKEN_OUTPUTS

```ts
const TOKEN_OUTPUTS: Record<number, number[]>
```

Where each spend puts a token:

| Spend | Token outputs |
|---|---|
| replicate (1) | 0 and 1 |
| transfer, hatch, price, buy, advance, burst | 0 |
| burn (4) | none |

The spender's own outputs are free, so the token's script anywhere else is not a token. `SPEND_NAME` names each spend
in a reason.

## pushedNumber

```ts
function pushedNumber(chunk): number | null
```

The number a chunk pushes: opcodes 0, -1 and 1 to 16, or a script number's bytes (little-endian, the top bit its sign).

## tokenOutputsOf

```ts
export function tokenOutputsOf(tx, txid: string, vout: number): number[]
```

Where the transaction's spend of `txid:vout` puts tokens, by the spend in that input's unlock (`TOKEN_OUTPUTS`); none
when it does not spend that outpoint, or spends it without the covenant's unlock. Its first is the token's own
continuation: a replication's egg back, at output 0.

## targetOf

```ts
export function targetOf(header: Uint8Array): bigint
```

A header's target, from its bits: the low 23 bits shifted by the size byte.

## hasWork

```ts
export const hasWork = (header: Uint8Array): boolean
```

The header's hash, read as a number, is at most its target.

## rootOf

```ts
const rootOf = (header: Uint8Array): string
```

A header's Merkle root, as a txid is written: its bytes 36 to 68, reversed.

## hatchHeaderFault

```ts
async function hatchHeaderFault(header: Uint8Array, egg, deps): Promise<string | 'waiting' | null>
```

Why a hatch's header fails, `'waiting'` while its egg's birth has no proof yet, or null when it passes. A phoenix's
traits come from the header its hatch brings, so the egg's birth is proved in that block. His words: *"That is still
needed for a replicated egg to prove an egg traits weren't faked. Just not needed for every 21 growth steps."*

The egg's birth is the transaction `born` names, or the one the egg sits in if it never moved. Its Merkle proof must
be its own. The header passes when it is the block that holds the birth, and the birth's proof reaches the root
inside it. Any other header passes only as a block lost in a reorg would:

- the birth's proof reaches the root of the egg's own block, the one the chain kept;
- the header builds on the same block the egg's block builds on;
- it carries real work;
- its target is within 2 times the egg's block's.

So no other real block passes, and a hatcher cannot pick the block with the best dice.

## walkFoenxyz

```ts
export async function walkFoenxyz(outpoint: string, deps, { genesis = FOENXYZ_GENESIS, script = null, known = null } = {}):
  Promise<{ result: 'proved' | 'waiting' | 'not proved'; steps: number; waiting?: number; reason?: string;
    proved: [outpoint: string, steps: number, script: string][] }>
```

With `script`, the token shown (its script, in hex) must be the one at the outpoint on chain.

Verified once, kept. With `known` (`has(outpoint)`, `get(outpoint)` → its steps back to the first egg, already
proved), a walk stops at a known outpoint: nothing below it is read again. It gives back `proved`: every outpoint it
proved on the way, with its steps and the script it proved, for the caller to keep. A walk waiting for the first egg's
block keeps nothing.

`deps`:

| Call | Answer |
|---|---|
| `getTx(txid)` | the transaction; it must hash to `txid` |
| `getProof(txid)` | the first egg's, and each hatch's egg's birth: `{ txId, blockHeight, merkleRoot, path }`, the root its block's header gives; null when not yet in a block |
| `getBlockOf(txid)` | `{ blockHeight, blockHash }`, or null |
| `getHeaderBytes(blockHash)` | the block's 80 bytes |

Each step:

1. reads the transaction, checks it hashes to its id, and checks its output is a foenxyz token;
2. takes each input that could spend a token: an unlock of the covenant's pushes or more (`FOENXYZ_UNLOCK_PUSHES`),
   whose output is a token;
3. reads the spend from that input's unlock, and for a hatch its header, each where the covenant's input line puts it
   (`foenxyzUnlockPush`);
4. checks the output is where that spend puts a token, and for a hatch, its header and its egg's birth in that block
   (`hatchHeaderFault`); a birth whose proof is not found yet makes the step "waiting";
5. walks that input back the same way, and stops at the first one proved.

The covenant does not fix which input a token is spent from. So a copy of a token spent beside it in the same
transaction is tried too, and cannot hide the real one: the step is proved if any of its token inputs is.

At the first egg, its Merkle proof is checked: it must be that transaction's own, and its path must reach the root of
its block's header. No other step asks for a proof but a hatch, for its egg's birth, so a step not yet in a block is
proved as it stands (unconfirmed is fine). A first egg or a hatch's egg's birth whose proof is not found yet makes the
result "waiting", never "not proved".

`steps` counts the spends from the first egg, and a reason names the first thing that fails. A history longer than
100,000 steps is not followed.

## quickFoenxyz

```ts
export async function quickFoenxyz(outpoint: string, deps, { genesis = FOENXYZ_GENESIS, script = null } = {}):
  Promise<{ result: 'checked' | 'not proved'; reason?: string; steps?: number }>
```

The quick check a wallet runs on its own: one step of the walk, by the walk's own rules and in its words. The
transaction hashes to its id; with `script`, its output is that token; its output is a foenxyz token; and one of its
inputs that could spend a token spends a token's output, with a spend that puts a token here. The genesis outpoint
needs no step. Nothing is asked of a block: no proof, no header. Only `deps.getTx` is used.

⚠ "checked" proves nothing about the token's history: a copy made two steps back, its first copy minted from a coin,
passes one step. Only the walk (`walkFoenxyz`) proves a token back to the first egg, his words: *"The verify button
is supposed to be a real check, checking one step proves nothing."*
