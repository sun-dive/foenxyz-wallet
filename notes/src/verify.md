# src/verify.js

Checks that a PHAR LAP token (an NFT) or edition is a genuine member of its collection, two ways:

- `verifyTokenLineage`, the quick check Check Incoming runs on its own: the token's TX1 carries a template, and its
  immediate parent (input 0's source) is a token of the same collection, or not a token at all (a genesis mint).
- `verifyTokenHistory`, what Verify runs: every step back to the collection's genesis, and the genesis in its block by
  its Merkle proof (PLAN.md Addendum C: "Optional deep verify walks the descent"). His words: *"The verify button is supposed to
  be a real check, checking one step proves nothing."*

⚠⚠ ONE STEP DOES NOT PROVE A TOKEN. An edition's covenant writes the outputs it names, and the outputs after them are
  the spender's own. So a spender can write an edition's script into an output of their own, and that copy can then be
  spent as an edition, every Merkle path real: jetmora's SV interpreter accepts both spends (test/token-history.mjs).
  One step back, the copy's parent is a real edition; only where that spend put it tells the copy apart. An NFT has no
  covenant at all: its owner writes any outputs. So the quick check passes a copy written into a spender's output, and
  only the walk proves a token.

Dependencies are injected so the logic is testable offline and the proof source is pluggable. In use, `walletProvider`
supplies raw transactions, Merkle proofs and block headers, BananaBlocks first and WhatsOnChain when it does not
answer. No indexer.

`verifyEditionCovenant` checks one edition's script against TX1's committed covenant; `verifyTokenHistory` makes that
check at every step.

## parentIdOf

```ts
const parentIdOf = (input: { txid?: Uint8Array } | undefined): string | undefined =>
```

⚠ An input carries its outpoint as WIRE bytes; everything a person or an API sees is the DISPLAY
  form, which is its reverse. This module compares txids as strings, so the conversion happens once,
  here, rather than at each comparison where forgetting it would silently match nothing.

## lockOf

```ts
const lockOf = (o: { script: Uint8Array } | undefined) =>
```

⚠ Outputs carry raw script bytes; the parsers want a script object.

## HeaderSource

```ts
export interface HeaderSource {
  isValidRootForHeight(root: string, height: number): Promise<boolean>
  currentHeight(): Promise<number>
}
```

Where block headers come from: does this merkle root belong to the block at this height.

★ It is an INTERFACE rather than an implementation so the proof source is pluggable and this module
  stays testable offline. `walletProvider` satisfies it, backed by two independent relays.
⚠⚠ WHATEVER SATISFIES IT MUST DISTINGUISH "no" FROM "could not ask". A tracker that returns false
  when it was merely rate-limited reports a valid token as invalid, which is worse than waiting: the
  caller acts on a wrong answer instead of a slow one. Our transport retries a 429 rather than
  surfacing it, precisely so this boundary never sees one.

## ProofLike

```ts
export interface ProofLike {
  verify(txid: string, chainTracker: HeaderSource): Promise<boolean>
}
```

Minimal proof shape: a merkle path that can check itself against a tracker.
⚠ The proof must be anchored to a block HEADER, never to a root it reports about itself. A proof that
  vouches for its own root proves nothing at all.

## VerifyDeps

```ts
export interface VerifyDeps {
  getRawTransaction(txId: string): Promise<Tx>
  /** Optional: fetch a Merkle proof for a txid (null if not yet mined). */
  getProof?: (txId: string) => Promise<ProofLike | null>
  /** Optional: header source for proof verification. */
  chainTracker?: HeaderSource
}
```

## VerifyResult

```ts
export interface VerifyResult {
  valid: boolean
  reason: string
  collectionId?: string
  isGenesis?: boolean
  /** ⚠ NOT YET MINED - not 'unverified'. The lineage is checked either way; see the note below. */
  unconfirmed?: boolean
}
```

## verifyTokenLineage

```ts
export async function verifyTokenLineage(
  tokenTx: Tx,
  outputIndex: number,
  deps: VerifyDeps,
): Promise<VerifyResult>
```

At `let tx1`:

1. Collection anchor: TX1 must exist and contain a TEMPLATE output.

At `if (tx1.txid() !== collectionId) {`:

Pin the anchor to its txid: the provider is NOT trusted, so the returned TX1 must actually hash to the
collection id the token commits to. This is what makes the immutable template fields (tokenName, rules,
covenant, fileHash, licence) tamper-evident — altering any of them changes TX1's txid, which no token
references. (The MPT immutability guarantee, enforced by Bitcoin's own hash rather than a re-derived chunk.)

At `const input0 = tokenTx.inputs[0]`:

2. Immediate parent (Input 0's source).

At `isGenesis = !(parentToken != null && parentToken.fields.tx1Ref === collectionId)`:

A same-collection token parent ⇒ descendant; otherwise this token is a genesis mint.

At `if (deps.getProof != null && deps.chainTracker != null) {`:

3. Optional confirmation: prove the relevant tx is mined.

At `return {`:

⚠⚠ NO PROOF YET DOES NOT MEAN UNVERIFIED. The lineage above has already been checked: the
  claimed TX1 exists and carries a template, and the immediate parent is a same-collection
  token or is not a token at all. That is what establishes the coins are real, and it was done
  HERE rather than taken on anyone's word.
  ⇒ A merkle proof adds INCLUSION - a miner accepted it and put work behind it - which is a
    different claim, and one made by somebody else. ⛔ So `unconfirmed` means "not yet mined",
    never "not yet checked", and a caller treating it as provisional is importing a
    confirmations model from a chain this is not.
  ★ More is available about a transaction in the MEMPOOL than about a mined one: its whole
    ancestry can be fetched and checked, whereas a mined transaction hands you an inclusion
    proof and nothing at all about its inputs.

At `return {`:

No proof source supplied → structural lineage check only.

## EditionVerifyResult

```ts
export interface EditionVerifyResult {
  valid: boolean
  reason: string
  collectionId?: string
  collectionName?: string
  /** This token's tx spends TX1 directly — i.e. it IS the publisher's original genesis mint. */
  isGenesis?: boolean
  /** Authoritative economics, proven equal to TX1's committed covenant (only set when valid). */
  publisherFeeSats?: number
  holderFeeSats?: number
}
```

─── Edition covenant binding ───────────────────────────────────────

## bytesEqual

```ts
const bytesEqual = (a: number[], b: number[]): boolean =>
```

## verifyEditionCovenant

```ts
export async function verifyEditionCovenant(
  tokenTx: Tx,
  outputIndex: number,
  deps: VerifyDeps,
): Promise<EditionVerifyResult>
```

Prove a token's locking script is byte-for-byte the covenant TX1 committed for its collection — i.e. it
enforces collection T's genuine, immutable rules (real publisher fee + split), not a look-alike with altered
economics.

⚠ It does not prove the edition descends from its genesis: a copy written into a spender's own output carries the
same bytes. `verifyTokenHistory` makes this check at every step and walks the descent.

Every edition's script = the committed template with only two identity fields spliced in (tx1Ref @7, owner
@40), so we reconstruct the expected script from TX1's template and compare. The v2 holder-set price is
legitimately per-edition, so that one field is neutralized before comparing.

At `let tx1`:

Fetch the collection anchor TX1 and read its committed covenant template C.

At `let expected`:

Reconstruct this token's expected script from C + its identity (tx1Ref + owner), then byte-match.

At `if (!bytesEqual(expected, actual)) {`:

⚠⚠ THE COMPARISON IS NOW EXACT, AND THAT IS A STRENGTHENING. A block here used to copy an 8-byte
price field across before comparing, because a second covenant version treated the price as
per-edition and a difference there was not a forgery. That version is gone, so every byte of a
genuine edition is reconstructible from the collection's committed template plus the owner's key.
⇒ Nothing about a real edition may differ from what we derive. Any difference is a counterfeit.

At `const in0 = tokenTx.inputs[0]`:

Genuine. Genesis = this token's tx spends TX1 directly (the publisher's original mint).

─── A token's whole history ─────────────────────────────────────────

## HISTORY_STEPS

```ts
const HISTORY_STEPS = 100000
```

A history longer than this is not followed.

## shortId

```ts
const shortId = (id: string): string
```

A txid's first 10 characters, as a reason names it.

## EDITION_PUTS

```ts
const EDITION_PUTS: Record<'replicate' | 'transfer' | 'burn', number[]>
```

Where each spend of an edition puts an edition, as its covenant writes the outputs it names:

| Spend | Edition outputs |
|---|---|
| replicate | 0 (the edition back) and 1 (the copy) |
| transfer | 0 |
| burn | none |

The outputs after those are the spender's own, so an edition's script anywhere else is not an edition. An NFT's
transfer puts the token at output 0 only (Addendum C: each transfer spends its parent as input 0). `SPEND_WORD` names
each spend in a reason.

## pushedBytes

```ts
function pushedBytes(chunk): number[] | null
```

The bytes a chunk pushes: OP_0 none, OP_1NEGATE 0x81, OP_1 to OP_16 their number; null for an opcode that pushes
nothing.

## editionSpendOf

```ts
export function editionSpendOf(unlock: Uint8Array): 'replicate' | 'transfer' | 'burn' | null
```

An edition's spend, read from its unlock as its covenant reads it. After its prefix the covenant takes the item below
the preimage (`3 OP_ROLL`), which is the unlock's second-to-last push, since an unlock is pushes only. Read as a
number, 2 is a burn (`OP_2 OP_NUMEQUAL`); otherwise true is a transfer and false a replication (`OP_IF`). So a number
written with extra zero bytes reads as the covenant reads it, and negative zero is false.

## memberOf

```ts
function memberOf(out): { collectionId: string; isEdition: boolean; ownerPubKeyHex?: string; terms? } | null
```

What an output is: an edition (its covenant's fields), a token (its PushDrop fields), or neither.

## templateOf

```ts
function templateOf(tx1): TemplateFields | null
```

The template a collection's TX1 carries, or null.

## verifyTokenHistory

```ts
export async function verifyTokenHistory(tokenTx: Tx, outputIndex: number, deps, { known = null } = {}):
  Promise<{ result: 'proved' | 'waiting' | 'not proved'; steps: number; waiting?: number; reason?: string;
    proved: [outpoint: string, steps: number, script: string][];
    collectionId?: string; isEdition?: boolean; collectionName?: string; terms? }>
```

Proves an NFT or edition genuine: an unforged history, back from its outpoint through input 0, to its collection's
genesis, and the genesis in its block by its Merkle proof. His words: *"The wallet is supposed to
actually be able to verify the token just as the MPT token wallet could."*

`deps`:

| Call | Answer |
|---|---|
| `getRawTransaction(txid)` | the transaction; it must hash to `txid` |
| `getProof(txid)` | the genesis's only: `{ txId, blockHeight, merkleRoot, path }`, the root its block's header gives; null when not yet in a block |

First the collection: its TX1 must hash to its id and carry a template, and an edition's must commit a covenant.

Each step back:

1. reads the transaction and checks it hashes to its id;
2. checks the output is a token of the collection, of the kind verified (an NFT's history is NFTs, an edition's
   editions);
3. for an edition, checks its script is byte for byte the covenant TX1 committed, with its own owner;
4. stops when input 0 spends an output of TX1: that transaction is the genesis. TX1's outputs are the publisher's, so
   only the publisher can mint one;
5. otherwise checks the output is where input 0's spend puts one (`EDITION_PUTS`; an NFT's transfer, output 0), and
   steps back to input 0's outpoint.

A copy minted from a coin fails at the coin, which is not a token. A copy written into a spender's own output fails
where it was written: it is not where that spend puts one.

Once the history holds back to the genesis, the genesis's Merkle proof is checked: it must be that transaction's own,
and its path must reach the root of its block's header. His words: *"Why do we need the block root or header? That is only relavant if we think the block explorer is
lying."* · *"The only block header that is needed is the genesis tx where we check the header and prove the genesis tx
was in that block"* No step between asks for a proof, so
a step not yet in a block is proved as it stands (unconfirmed is fine). Only a genesis not yet in a block makes the
result "waiting", never "not proved".

Verified once, kept. `known(collectionId)` gives the collection's outpoints already proved (`has`, `get` → its steps
from the genesis); the walk stops at one, and nothing below it is read again. They are kept per collection, because a
known outpoint is not checked again as a token of the collection. It gives back `proved`: every outpoint it proved,
with its steps and its script, for the caller to keep. A walk waiting for its genesis's block keeps nothing.

`steps` counts the spends from the genesis; a reason names the first thing that fails.
