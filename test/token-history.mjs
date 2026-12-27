// © 2026 sun-dive — Business Source License 1.1 (see LICENSE).
/**
 * A token's whole history, as its Verify checks it (src/verify.js, verifyTokenHistory): every step back to its
 * collection's genesis a spend that puts the token where that spend puts it, each transaction hashing to its id, each
 * in its block by its Merkle proof and its block's header, an edition's covenant its collection's at every step, and
 * the genesis funded by the collection's TX1, so the publisher's own mint. His words: "The verify button is supposed to
 * be a real check, checking one step proves nothing." Built from real transactions, made by the wallet's own
 * builders, and every cheat from them.
 *
 *   node test/token-history.mjs
 */
import { link } from './link.mjs'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { Signer, txidToWire } from '../impl/js/signer.mjs'
import { Tx } from '../impl/js/transaction.mjs'
import { LockingScript } from '../impl/js/script.mjs'
import { toHex } from '../impl/js/bytes.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
let pass = 0, fail = 0
const ok = (c, w) => { c ? pass++ : (fail++, console.log(`  ✗ ${w}`)) }

const tmp = mkdtempSync(join(tmpdir(), 'th-'))
for (const m of ['verify', 'collectionBuilder', 'transfer', 'editionBuilder', 'covenant', 'tokenCodec']) {
  await link({ entryPoints: [join(HERE, '..', 'src', `${m}.js`)], outfile: join(tmp, `${m}.mjs`) })
}
const lib = (m) => import(pathToFileURL(join(tmp, `${m}.mjs`)).href)
const V = await lib('verify'), CB = await lib('collectionBuilder'), TR = await lib('transfer')
const EB = await lib('editionBuilder'), CV = await lib('covenant'), TC = await lib('tokenCodec')
rmSync(tmp, { recursive: true, force: true })

const key = (n) => Signer.fromSeed(new Uint8Array(64).fill(n))
const publisher = key(71), alice = key(72), bob = key(73), mallory = key(74)
const pubHex = (k) => toHex(k.publicKey())
const sha = (s) => createHash('sha256').update(s).digest('hex')
// A coin of `k`'s: a real transaction paying it, kept beside the others so a walk that reaches it can read it
const chain = new Map()
const keep = (tx) => { chain.set(tx.txid(), tx); return tx }
function coin(k, label, sats = 1_000_000) {
  const tx = keep(new Tx(1, [{ txid: txidToWire(sha(label)), vout: 0, script: new Uint8Array(0), sequence: 0xffffffff }], [{ value: sats, script: k.lockingScript() }], 0))
  return [{ utxo: { txId: tx.txid(), outputIndex: 0, satoshis: sats, script: '' } }]
}
const changeOf = (r) => [{ utxo: { txId: r.tx.txid(), outputIndex: r.changeVout, satoshis: r.tx.outputs[r.changeVout].value, script: '' } }]

// ── an NFT collection: TX1, its genesis funded by TX1's change, then two transfers ──
const nftTx1 = await CB.buildTemplateTx({ key: publisher, funding: coin(publisher, 'nft tx1'), template: { tokenName: 'A Collection', tokenRules: '0003000000000001', covenantScript: '' } })
keep(nftTx1.tx)
const C = nftTx1.tx1Id
const nftGenesis = await CB.buildGenesisTx({ key: publisher, funding: changeOf(nftTx1), tx1Id: C, mintCount: 2 })
keep(nftGenesis.tx)
const toAlice = await TR.buildTransferTx({ tokenSourceTx: nftGenesis.tx, tokenOutputIndex: 0, key: publisher, funding: coin(publisher, 'to alice'), recipientPubKeyHex: pubHex(alice) })
keep(toAlice.tx)
const toBob = await TR.buildTransferTx({ tokenSourceTx: toAlice.tx, tokenOutputIndex: 0, key: alice, funding: coin(alice, 'to bob'), recipientPubKeyHex: pubHex(bob) })
keep(toBob.tx)

// ── an edition collection: TX1 committing the covenant, its genesis, a replication, a transfer of the copy, a burn ──
const TERMS = { publisherPubKeyHash: Array.from(publisher.hash160()), publisherFeeSats: 500, holderFeeSats: 1500, tokenSats: 1000 }
const templateLock = CV.buildEditionLock({ tx1Ref: new Array(32).fill(0), ownerPubKey: new Array(33).fill(0), ...TERMS })
const edTx1 = await CB.buildTemplateTx({ key: publisher, funding: coin(publisher, 'edition tx1'), outputSats: 1000,
  template: { tokenName: 'Editions', tokenRules: TC.encodeTokenRules(0, 0, TC.RESTRICTION_REPLICABLE, 1), covenantScript: toHex(templateLock.toBinary()) } })
keep(edTx1.tx)
const E = edTx1.tx1Id
const edGenesis = await EB.buildEditionGenesisTx({ key: publisher, funding: changeOf(edTx1), tx1Ref: E, terms: TERMS, ownerPubKey: Array.from(alice.publicKey()), mintCount: 1 })
keep(edGenesis.tx)
const editionAt = (tx, i) => ({ txId: tx.txid(), outputIndex: i, satoshis: tx.outputs[i].value, lockBytes: Array.from(tx.outputs[i].script) })
const replicated = await EB.buildReplicateTx({ edition: editionAt(edGenesis.tx, 0), buyerKey: bob, funding: coin(bob, 'replicate'), terms: TERMS })
keep(replicated.tx)
const copyGiven = await EB.buildEditionTransferTx({ edition: editionAt(replicated.tx, 1), ownerKey: bob, newOwnerPubKey: Array.from(mallory.publicKey()), funding: coin(bob, 'give the copy') })
keep(copyGiven.tx)
const burnt = await EB.buildEditionBurnTx({ edition: editionAt(replicated.tx, 0), ownerKey: alice, funding: coin(alice, 'burn') })
keep(burnt.tx)

// The chain as a verifier reads it: each transaction in a block of its own unless left out of blocks
function deps({ unmined = [], proof = {}, header = {}, swap = {}, hide = [] } = {}) {
  const asked = []
  const heightOf = new Map([...chain.keys()].map((id, i) => [id, 900000 + i]))
  return {
    asked,
    getRawTransaction: async (id) => {
      asked.push(`tx ${id}`)
      if (hide.includes(id)) throw new Error(`not recorded: tx ${id}`)
      const tx = swap[id] ?? chain.get(id)
      if (tx == null) throw new Error(`not recorded: tx ${id}`)
      return tx
    },
    getProof: async (id) => {
      asked.push(`proof ${id}`)
      if (id in proof) return proof[id]
      return unmined.includes(id) || !heightOf.has(id) ? null : { txId: id, blockHeight: heightOf.get(id), merkleRoot: id, path: [] }
    },
    getHeader: async (h) => {
      asked.push(`header ${h}`)
      if (h in header) return header[h]
      const id = [...heightOf].find(([, x]) => x === h)?.[0]
      return { merkleRoot: id }
    },
  }
}
const history = (tx, i, d = deps(), known = null) => V.verifyTokenHistory(tx, i, d, { known: known == null ? null : (c) => (c === C || c === E ? known : null) })
  .catch((e) => ({ result: 'threw', reason: e.message }))
const said = (r) => `${r.result}${r.steps != null ? `, ${r.steps} steps` : ''}${r.reason ? ` (${r.reason})` : ''}`

console.log('1 · a real history, back to its genesis')
const r1 = await history(toBob.tx, 0)
ok(r1.result === 'proved' && r1.steps === 2, `★★★ an NFT two transfers from its genesis: ${said(r1)}`)
ok(JSON.stringify(r1.proved.map(([o, n]) => [o, n])) === JSON.stringify([[`${nftGenesis.tx2Id}:0`, 0], [`${toAlice.txId}:0`, 1], [`${toBob.txId}:0`, 2]]),
   '★★ every step proved, each with its steps from the genesis')
const r2 = await history(nftGenesis.tx, 1)
ok(r2.result === 'proved' && r2.steps === 0, `the genesis's second token: ${said(r2)}`)
const r3 = await history(copyGiven.tx, 0)
ok(r3.result === 'proved' && r3.steps === 2, `★★★ an edition's copy, replicated and given on: ${said(r3)}`)
const r4 = await history(replicated.tx, 0)
ok(r4.result === 'proved' && r4.steps === 1, `the edition back from its replication: ${said(r4)}`)

console.log('2 · copies, and outputs no spend made a token')
const copyFromCoin = keep(new Tx(1, [{ txid: txidToWire(coin(mallory, 'a copy')[0].utxo.txId), vout: 0, script: new Uint8Array(0), sequence: 0xffffffff }],
  [{ value: 1, script: toBob.tx.outputs[0].script }], 0))
const r5 = await history(copyFromCoin, 0)
ok(r5.result === 'not proved' && /is not a token of its collection/.test(r5.reason ?? ''), `★★★ an NFT copied onto an output minted from a coin: ${said(r5)}`)
const malloryHas = keep((await TR.buildTransferTx({ tokenSourceTx: toBob.tx, tokenOutputIndex: 0, key: bob, funding: coin(bob, 'to mallory'), recipientPubKeyHex: pubHex(mallory) })).tx)
const doubled = await TR.buildTransferTx({ tokenSourceTx: malloryHas, tokenOutputIndex: 0, key: mallory, funding: coin(mallory, 'double'), recipientPubKeyHex: pubHex(mallory) })
doubled.tx.outputs.push({ value: 1, script: doubled.tx.outputs[0].script })
keep(doubled.tx)
const r6 = await history(doubled.tx, doubled.tx.outputs.length - 1)
const r6b = await history(doubled.tx, 0)
ok(r6.result === 'not proved' && /is not where a transfer puts a token/.test(r6.reason ?? '') && r6b.result === 'proved',
   `★★★ a second token written into a transfer of a real one: ${said(r6)}; the real one: ${r6b.result}`)
const formerOwner = keep(new Tx(1, [{ txid: txidToWire(toBob.txId), vout: toBob.changeVout, script: new Uint8Array(0), sequence: 0xffffffff }],
  [{ value: 1, script: toBob.tx.outputs[0].script }], 0))
const r7 = await history(formerOwner, 0)
ok(r7.result === 'not proved' && /is not a token of its collection/.test(r7.reason ?? ''), `★★ a former owner's change, spent into a copy of the token it came with: ${said(r7)}`)
const ownGenesis = await CB.buildGenesisTx({ key: mallory, funding: coin(mallory, 'her own mint'), tx1Id: C, mintCount: 1 })
keep(ownGenesis.tx)
const r8 = await history(ownGenesis.tx, 0)
ok(r8.result === 'not proved' && /is not a token of its collection/.test(r8.reason ?? ''), `★★★ a genesis of the collection not funded by its TX1: ${said(r8)}`)
// A transfer of the edition with its script written into an output of the spender's own, the unlock made over the
// final outputs, so the covenant accepts it: the covenant checks the outputs it names, and the rest are the spender's
const plantedAt = 2
function plantedTransfer() {
  const from = editionAt(copyGiven.tx, 0)
  const t = new Tx(2, [{ txid: txidToWire(from.txId), vout: from.outputIndex, script: new Uint8Array(0), sequence: 0xffffffff }], [], 0)
  const funding = coin(mallory, 'plant')
  CB.addFunding(t, funding)
  t.outputs.push({ value: from.satoshis, script: Uint8Array.from(CV.swapEditionOwner(from.lockBytes, Array.from(alice.publicKey()))) })
  t.outputs.push({ value: 1, script: alice.lockingScript() })
  t.outputs.push({ value: from.satoshis, script: Uint8Array.from(CV.swapEditionOwner(from.lockBytes, Array.from(mallory.publicKey()))) })
  t.outputs.push({ value: 1_000_000 - 3000, script: mallory.lockingScript() })
  t.inputs[0].script = Uint8Array.from(EB.transferUnlock(t, 0, { ownerKey: mallory, newOwnerPubKey: Array.from(alice.publicKey()), lockBytes: from.lockBytes, sourceSatoshis: from.satoshis }))
  CB.signFunding(t, mallory, funding, 1)
  return { tx: keep(t), from }
}
const planted = plantedTransfer()
const r9 = await history(planted.tx, plantedAt)
const r9b = await history(planted.tx, 0)
ok(r9.result === 'not proved' && /is not where a transfer puts an edition/.test(r9.reason ?? '') && r9b.result === 'proved',
   `★★★ an edition's script written into a transfer's own output, its Merkle paths all real: ${said(r9)}; the edition the transfer made: ${r9b.result}`)
const JUDGE = join(HERE, '..', '..', 'jetmora', 'basic', 'test', 'spend-sv.php')
if (existsSync(JUDGE)) {
  const v = JSON.parse(execFileSync('php', [JUDGE, 'judge'], { input: JSON.stringify([{ tx: planted.tx.hex(), input: 0, lock: toHex(Uint8Array.from(planted.from.lockBytes)),
    amount: planted.from.satoshis, unlock: toHex(planted.tx.inputs[0].script) }]) }).toString())
  ok(v[0]?.ok === true, `★★ …and the covenant accepts that transfer, judged by jetmora's SV interpreter (${v[0]?.ok ? 'accepted' : v[0]?.error}): only Verify tells the copy apart`)
} else console.log(`  ⚪ the covenant's verdict on it not judged: jetmora's judge is not at ${JUDGE}`)
// Minted against the collection's TX1, so only the covenant's bytes tell it apart
const cheaper = CV.buildEditionLock({ tx1Ref: Array.from(Buffer.from(E, 'hex')), ownerPubKey: Array.from(mallory.publicKey()), ...TERMS, publisherFeeSats: 1 })
const lookAlike = keep(new Tx(2, [{ txid: txidToWire(E), vout: 0, script: new Uint8Array(0), sequence: 0xffffffff }],
  [{ value: 1000, script: Uint8Array.from(cheaper.toBinary()) }], 0))
const r10 = await history(lookAlike, 0)
ok(r10.result === 'not proved' && /does not carry its collection's covenant/.test(r10.reason ?? ''), `★★ an edition minted against its TX1 with other fees than TX1 commits: ${said(r10)}`)
ok([await history(burnt.tx, 0)].every((r) => r.result === 'not proved'), 'a burn leaves no edition')
// A burn's outputs are its owner's own: one written as an NFT of the edition's collection
const burntInto = keep(new Tx(2, [{ txid: txidToWire(planted.tx.txid()), vout: 0, script: Uint8Array.from([0x01, 0x00, 0x52, 0x01, 0x00]), sequence: 0xffffffff }],
  [{ value: 1, script: TC.buildTokenScript(pubHex(alice), { tx1Ref: E, stateData: '' }).toBinary() }], 0))
const r10b = await history(burntInto, 0)
ok(r10b.result === 'not proved' && /is not a token of its collection/.test(r10b.reason ?? ''), `★★ an edition burnt into an NFT of its collection by its holder: ${said(r10b)}`)

console.log('3 · nothing taken on trust')
const altered = Tx.parse(toAlice.tx.hex()); altered.outputs[0] = { value: 1, script: toBob.tx.outputs[0].script }
const r11 = await history(toBob.tx, 0, deps({ swap: { [toAlice.txId]: altered } }))
ok(r11.result === 'not proved' && /does not hash to its id/.test(r11.reason ?? ''), `★★★ a transfer's bytes swapped under its real id: ${said(r11)}`)
// Each proof below holds against a real block's header, so only the check it names tells it apart
const heightOf = (id) => 900000 + [...chain.keys()].indexOf(id)
const r12 = await history(toBob.tx, 0, deps({ proof: { [toAlice.txId]: { txId: toAlice.txId, blockHeight: heightOf(toBob.txId), merkleRoot: toBob.txId, path: [{ hash: 'ab'.repeat(32), position: 'R' }] } } }))
ok(r12.result === 'not proved' && /Merkle proof does not reach its block's root/.test(r12.reason ?? ''), `★★★ a proof naming a real block, its path bent: ${said(r12)}`)
const r13 = await history(toBob.tx, 0, deps({ proof: { [toAlice.txId]: { txId: toAlice.txId, blockHeight: 2, merkleRoot: toAlice.txId, path: [] } }, header: { 2: { merkleRoot: '00'.repeat(32) } } }))
ok(r13.result === 'not proved' && /Merkle root is not block 2's/.test(r13.reason ?? ''), `★★ a block whose root is another: ${said(r13)}`)
const r14 = await history(toBob.tx, 0, deps({ proof: { [toAlice.txId]: { txId: nftGenesis.tx2Id, blockHeight: heightOf(nftGenesis.tx2Id), merkleRoot: nftGenesis.tx2Id, path: [] } } }))
ok(r14.result === 'not proved' && /Merkle proof is another transaction's/.test(r14.reason ?? ''), `★★★ another transaction's proof, real in its own block: ${said(r14)}`)
const noTemplate = keep(new Tx(1, [], [{ value: 1, script: publisher.lockingScript() }], 0))
const pointsAtNothing = keep(new Tx(1, [{ txid: txidToWire(noTemplate.txid()), vout: 0, script: new Uint8Array(0), sequence: 0xffffffff }],
  [{ value: 1, script: TC.buildTokenScript(pubHex(mallory), { tx1Ref: noTemplate.txid(), stateData: '' }).toBinary() }], 0))
const r15 = await history(pointsAtNothing, 0)
ok(r15.result === 'not proved' && /carries no template/.test(r15.reason ?? ''), `★ a token whose TX1 carries no template: ${said(r15)}`)

console.log('4 · not yet in a block, and steps kept')
const r16 = await history(toBob.tx, 0, deps({ unmined: [toBob.txId] }))
ok(r16.result === 'waiting' && r16.steps === 2 && r16.waiting === 1 && r16.proved.length === 2 && !r16.proved.some(([o]) => o.startsWith(toBob.txId)),
   `★★ a transfer not yet in a block: ${said(r16)}, and everything below it kept as proved`)
const d17 = deps({ hide: [nftGenesis.tx2Id] })
const r17 = await history(toBob.tx, 0, d17, new Map([[`${toAlice.txId}:0`, 1]]))
ok(r17.result === 'proved' && r17.steps === 2 && !d17.asked.some((q) => q.includes(nftGenesis.tx2Id)),
   `★★★ a step already proved and kept: the check stops there, nothing below it read (${said(r17)})`)
const d18 = deps()
await history(toBob.tx, 0, d18)
ok(d18.asked.filter((q) => q.startsWith('proof ')).length === 3, `each step's proof asked once: ${d18.asked.filter((q) => q.startsWith('proof ')).length}`)

console.log("5 · an edition's spend, read as its covenant reads it")
const spendOf = (tx) => V.editionSpendOf(Uint8Array.from(tx.inputs[0].script))
ok(spendOf(replicated.tx) === 'replicate' && spendOf(copyGiven.tx) === 'transfer' && spendOf(burnt.tx) === 'burn',
   `a replication, a transfer and a burn, each read from its unlock: ${spendOf(replicated.tx)}, ${spendOf(copyGiven.tx)}, ${spendOf(burnt.tx)}`)

console.log(`\n${fail === 0 ? '✅' : '⚠'}  ${pass} passed · ${fail} failed   [token history · every step back to the genesis, every cheat built from real transactions]`)
process.exit(fail === 0 ? 0 : 1)
