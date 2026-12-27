// © 2026 sun-dive — Business Source License 1.1 (see LICENSE).
/**
 * foenxyz's walk (src/foenxyzWalk.js): each egg and phoenix proved back to the first one, every step a spend that puts
 * the token where the covenant puts it, each hatch's header its egg's own block (or a block lost beside it, with real
 * work at its difficulty) and the egg's birth proved in that block by its Merkle proof, the first egg's Merkle proof
 * reaching its block's root, and nothing taken on trust between: each transaction read must hash to its id, the token
 * shown must be the one on chain, and a copy spent beside the real token cannot hide it. No other step asks for a proof:
 * a step not yet in a block is proved as it stands. Replayed offline from a walk run once on the chain (test/foenxyz-walk-vectors.json, made by
 * tools/gen-foenxyz-walk-vectors.mjs; it stays local), and each cheat built from those real transactions.
 *
 *   node test/foenxyz-walk.mjs
 */
import { link } from './link.mjs'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Tx, dsha256 } from '../impl/js/transaction.mjs'
import { Script } from '../impl/js/script.mjs'
import { toHex, fromHex, reversed } from '../impl/js/bytes.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
let pass = 0, fail = 0
const ok = (c, w) => { c ? pass++ : (fail++, console.log(`  ✗ ${w}`)) }

// ⚠ NOT IN THE REPOSITORY — the vectors are local. ⇒ SKIP loudly rather than pass silently.
let V = null
try { V = JSON.parse(readFileSync(join(HERE, 'foenxyz-walk-vectors.json'), 'utf8')) } catch {}
if (V === null) { console.log('⚪  SKIPPED  [foenxyz walk · vectors not present locally: node tools/gen-foenxyz-walk-vectors.mjs <txid:vout> …]'); process.exit(0) }

const tmp = mkdtempSync(join(tmpdir(), 'fxw-'))
await link({ entryPoints: [join(HERE, '..', 'src', 'foenxyzWalk.js')], outfile: join(tmp, 'w.mjs') })
await link({ entryPoints: [join(HERE, '..', 'src', 'foenxyz.js')], outfile: join(tmp, 'f.mjs') })
const W = await import(pathToFileURL(join(tmp, 'w.mjs')).href)
const F = await import(pathToFileURL(join(tmp, 'f.mjs')).href)
rmSync(tmp, { recursive: true, force: true })
// ⚠ The recording is of real tokens on mainnet; once the covenant moves to a new beta, they are another script, which
//   this wallet no longer reads. ⇒ SKIP loudly until a life of this beta is recorded.
const [genesisTx, genesisOut] = V.genesis.split(':')
if (F.parseFoenxyzScript(Tx.parse(V.seen.tx[genesisTx]).outputs[Number(genesisOut)].script) == null) {
  console.log('⚪  SKIPPED  [foenxyz walk · the recorded walk is of another beta\'s tokens: record a life of this one: node tools/gen-foenxyz-walk-vectors.mjs <txid:vout> …]')
  process.exit(0)
}

/** The chain as it answered, with whatever a case changes on top; an answer it never gave fails the case. */
function chain(change = {}) {
  const missing = []
  const tx = { ...V.seen.tx, ...(change.tx ?? {}) }
  const hidden = new Set(change.hide ?? []), hiddenTx = new Set(change.hideTx ?? [])
  const answer = (kind, map, key) => {
    if (!(key in map) || ((kind === 'tx' || kind === 'proof') && hidden.has(key)) || (kind === 'tx' && hiddenTx.has(key))) { missing.push(`${kind} ${key}`); throw new Error(`not recorded: ${kind} ${key}`) }
    return map[key]
  }
  return {
    missing,
    deps: {
      getTx: async (id) => Tx.parse(answer('tx', tx, id)),
      getProof: async (id) => (change.proof && id in change.proof ? change.proof[id] : answer('proof', V.seen.proof, id)),
      getBlockOf: async (id) => (change.blockOf && id in change.blockOf ? change.blockOf[id] : answer('blockOf', V.seen.blockOf, id)),
      getHeaderBytes: async (hash) => fromHex(change.headerBytes && hash in change.headerBytes ? change.headerBytes[hash] : answer('headerBytes', V.seen.headerBytes, hash)),
    },
  }
}
const walk = (outpoint, change, script, known) => { const c = chain(change); return W.walkFoenxyz(outpoint, c.deps, { genesis: V.genesis, script, known }).then((r) => ({ ...r, missing: c.missing }), (e) => ({ result: 'threw', reason: e.message, missing: c.missing })) }
const idOf = (hex) => Tx.parse(hex).txid()
const [phoenix, theirEgg] = V.walks
const PS = phoenix.result.steps, ES = theirEgg.result.steps
const hatchId = phoenix.outpoint.split(':')[0]
const hatchTx = Tx.parse(V.seen.tx[hatchId])
const unlock = Script.fromBinary(hatchTx.inputs[0].script)
/** Where an input the covenant takes sits in a token input's unlock, as the walk reads it. */
const at = (chunks, name) => chunks.length - F.FOENXYZ_UNLOCK_PUSHES + 1 + F.FOENXYZ_INPUTS.findIndex(([n]) => n === name)
const realHeader = Uint8Array.from(unlock.chunks[at(unlock.chunks, 'header')].data)
const eggId = toHex(reversed(hatchTx.inputs[0].txid))
const eggBorn = Object.keys(V.seen.blockOf)[0]
const eggBlock = V.seen.blockOf[eggBorn]
/** The hatch again with another header in its unlock: a new transaction, recorded beside the real ones. */
function hatchWith(header) {
  const tx = Tx.parse(V.seen.tx[hatchId])
  const chunks = Script.fromBinary(tx.inputs[0].script).chunks
  chunks[at(chunks, 'header')] = { op: header.length <= 75 ? header.length : 0x4c, data: Uint8Array.from(header) }
  tx.inputs[0].script = Script.toBinary(chunks)
  return tx.hex()
}

console.log('1 · the walk as it ran on the chain')
for (const w of V.walks) {
  const r = await walk(w.outpoint)
  ok(r.result === w.result.result && r.steps === w.result.steps && r.missing.length === 0,
     `${w.outpoint.slice(0, 10)}…:${w.outpoint.split(':')[1]} replays as it ran: ${r.result}, ${r.steps} steps${r.reason ? ` (${r.reason})` : ''}`)
}
ok(phoenix.result.result === 'proved' && PS === 2 && theirEgg.result.result === 'proved' && ES === 5,
   "★★★ the life recorded: the genesis egg, hatched after its one copy, proved back to it in 2 steps; a buyer's copy of nft.sale's egg in 5")
const g = await walk(V.genesis)
ok(g.result === 'proved' && g.steps === 0, 'the genesis egg itself: proved, no steps')

console.log('2 · what is not a token, or not descended from the first one')
const replicaId = Object.keys(V.seen.tx).find((id) => { const t = Tx.parse(V.seen.tx[id]); return t.outputs.length === 5 && t.outputs[1].script.length === F.FOENXYZ_SCRIPT_BYTES })
const r2 = await walk(`${replicaId}:2`)
ok(r2.result === 'not proved' && /is not a foenxyz token/.test(r2.reason), `★ a replication's payment output: ${r2.reason}`)
const planted = Tx.parse(V.seen.tx[replicaId]); planted.outputs[2] = { value: 1, script: planted.outputs[1].script }
const plantedHex = planted.hex(), plantedId = idOf(plantedHex)
const r3 = await walk(`${plantedId}:2`, { tx: { [plantedId]: plantedHex } })
ok(r3.result === 'not proved' && /output 2 of .* is not where a replication puts a token/.test(r3.reason), `★★ a token's script planted in a spender's output: ${r3.reason ?? r3.result}`)
const coinOwner = Object.keys(V.seen.tx).find((id) => Tx.parse(V.seen.tx[id]).outputs.some((o) => o.script.length === 25))
const fake = new Tx(2, [{ txid: reversed(fromHex(coinOwner)), vout: Tx.parse(V.seen.tx[coinOwner]).outputs.findIndex((o) => o.script.length === 25), script: new Uint8Array(0), sequence: 0xffffffff }],
  [{ value: 1, script: Tx.parse(V.seen.tx[V.genesis.split(':')[0]]).outputs[0].script }], 0)
const fakeId = fake.txid()
const r4 = await walk(`${fakeId}:0`, { tx: { [fakeId]: fake.hex() } })
ok(r4.result === 'not proved' && /spends no foenxyz token, so it does not go back to the first egg/.test(r4.reason), `★★ a token's script minted from a coin, a copy of the genesis egg: ${r4.reason ?? r4.result}`)

console.log("3 · each hatch's header: its egg's block, or a block lost beside it with real work")
const before = fromHex(V.before[0].header)
ok(W.hasWork(realHeader) && W.hasWork(before), "real headers carry real work (the hatch's block and the block before it)")
const other = hatchWith(before), otherId = idOf(other)
const eggsOwn = { [eggBlock.blockHash]: toHex(realHeader) }
const r5 = await walk(`${otherId}:0`, { tx: { [otherId]: other }, headerBytes: eggsOwn })
ok(r5.result === 'not proved' && /is not its egg's block, \d+, nor a block lost beside it/.test(r5.reason), `★★★ a hatch with another real block's header (block ${V.before[0].height}): ${r5.reason ?? r5.result}`)
const weakHeader = Uint8Array.from(realHeader); weakHeader[76] ^= 1
const weak = hatchWith(weakHeader), weakId = idOf(weak)
const r6 = await walk(`${weakId}:0`, { tx: { [weakId]: weak }, headerBytes: eggsOwn })
ok(!W.hasWork(weakHeader) && r6.result === 'not proved' && /too little work/.test(r6.reason), `★★ a hatch whose header is built on the egg's block's parent, its nonce changed: ${r6.reason ?? r6.result}`)
// The chain kept another block at the egg's height, of other transactions: its root is another, and the egg's birth's
// proof reaches the kept block's root (here a block of the birth alone, so its root is the birth's id)
const keptBlock = Uint8Array.from(realHeader); keptBlock.set(reversed(fromHex(eggBorn)), 36)
const keptId = toHex(reversed(dsha256(keptBlock)))
const birthInKept = { [eggBorn]: { txId: eggBorn, blockHeight: eggBlock.blockHeight, merkleRoot: eggBorn, path: [] } }
const r7 = await walk(phoenix.outpoint, { blockOf: { [eggBorn]: { ...eggBlock, blockHash: keptId } }, headerBytes: { [keptId]: toHex(keptBlock) }, proof: birthInKept })
ok(r7.result === 'proved' && r7.steps === PS, `★★★ a block lost in a reorg passes: the chain kept another block at ${eggBlock.blockHeight}, the egg's birth proved in it, and the hatch's, built on the same parent with real work, still proves (${r7.result}${r7.reason ? `: ${r7.reason}` : ''})`)
const r7b = await walk(phoenix.outpoint, { blockOf: { [eggBorn]: { ...eggBlock, blockHash: keptId } }, headerBytes: { [keptId]: toHex(keptBlock) } })
ok(r7b.result === 'not proved' && /its egg's birth's Merkle proof does not reach its block's root/.test(r7b.reason ?? ''), `★★ the kept block's root another, and the egg's birth's proof not reaching it: ${r7b.reason ?? r7b.result}`)
const easier = Uint8Array.from(keptBlock); easier[75] += 2
const easierId = toHex(reversed(dsha256(easier)))
const r8 = await walk(phoenix.outpoint, { blockOf: { [eggBorn]: { ...eggBlock, blockHash: easierId } }, headerBytes: { [easierId]: toHex(easier) }, proof: birthInKept })
ok(r8.result === 'not proved' && /not at its egg's block's difficulty/.test(r8.reason), `★ a block lost beside it, but the kept block's difficulty far from its own: ${r8.reason}`)
const short79 = hatchWith(realHeader.subarray(0, 79)), short79Id = idOf(short79)
const r9 = await walk(`${short79Id}:0`, { tx: { [short79Id]: short79 } })
ok(r9.result === 'not proved' && /no 80-byte header/.test(r9.reason), `a header of 79 bytes: ${r9.reason}`)

console.log("4 · the first egg proved in its block, and each hatch's egg's birth; no other step asks for a proof")
const genesisId = V.genesis.split(':')[0]
const proofsAsked = async (outpoint) => {
  const c = chain(), asked = []
  await W.walkFoenxyz(outpoint, { ...c.deps, getProof: (id) => { asked.push(id); return c.deps.getProof(id) } }, { genesis: V.genesis })
  return asked
}
const a1 = await proofsAsked(phoenix.outpoint), a2 = await proofsAsked(theirEgg.outpoint)
ok(eggBorn === genesisId && a1.length === 2 && a1.every((id) => id === genesisId) && a2.length === 1 && a2[0] === genesisId,
   `★★★ the proofs asked: for the phoenix its hatch's egg's birth, here the first egg's own, and the first egg's (${a1.length}); for the egg, the first egg's alone (${a2.length})`)
const p = V.seen.proof[genesisId]
const badPath = { ...p, path: p.path.map((n, i) => (i === 0 ? { ...n, hash: n.hash.replace(/^./, (c) => (c === '0' ? '1' : '0')) } : n)) }
const r10 = await walk(phoenix.outpoint, { proof: { [genesisId]: badPath } })
const r10b = await walk(theirEgg.outpoint, { proof: { [genesisId]: badPath } })
ok(p.path.length > 0 && /^its egg's birth's Merkle proof does not reach its block's root$/.test(r10.reason ?? '') && /^c5a2785dd4…'s Merkle proof does not reach its block's root$/.test(r10b.reason ?? ''),
   `★★ the first egg's proof with one sibling changed: at the phoenix's hatch, "${r10.reason}"; at the egg's first egg, "${r10b.reason}"`)
const r13 = await walk(phoenix.outpoint, { proof: { [genesisId]: V.seen.proof[eggId] } })
const r13b = await walk(theirEgg.outpoint, { proof: { [genesisId]: V.seen.proof[eggId] } })
ok(/has another transaction's Merkle proof/.test(r13.reason ?? '') && /Merkle proof is another transaction's/.test(r13b.reason ?? ''),
   `★★ another transaction's real proof given for the first egg: at the hatch, "${r13.reason ?? r13.result}"; at the first egg, "${r13b.reason ?? r13b.result}"`)
const r11 = await walk(phoenix.outpoint, { proof: { [genesisId]: null } })
const r11b = await walk(theirEgg.outpoint, { proof: { [genesisId]: null } })
ok(r11.result === 'waiting' && r11.steps === PS && r11.proved.length === 0 && r11b.result === 'waiting' && r11b.steps === ES,
   `★ the first egg's proof not found: waiting, and nothing kept (${r11.result}, ${r11.proved.length} kept; the egg ${r11b.result})`)
const eggOut = `${eggId}:${hatchTx.inputs[0].vout}`
const r11c = await walk(phoenix.outpoint, { proof: { [genesisId]: null } }, undefined, new Map([[eggOut, PS - 1]]))
ok(r11c.result === 'waiting' && r11c.steps === PS && !r11c.proved.some(([o]) => o === phoenix.outpoint),
   `★★ its egg already kept, the hatch's egg's birth's proof not found: the phoenix waits, not kept (${r11c.result}${r11c.reason ? `: ${r11c.reason}` : ''})`)
const r12 = await walk(phoenix.outpoint, { hide: [], proof: { [hatchId]: null, [eggId]: null } })
const kept12 = new Map(r12.proved.map(([o, n]) => [o, n]))
ok(r12.result === 'proved' && r12.steps === PS && kept12.get(phoenix.outpoint) === PS && kept12.get(V.genesis) === 0,
   `★★ the steps between not yet in a block: proved, and kept, as unconfirmed is fine (${r12.result}, ${kept12.size} kept)`)

console.log('5 · an unforged history: nothing taken on trust')
const swapped = Tx.parse(V.seen.tx[hatchId])
const rarer = Uint8Array.from(swapped.outputs[0].script); rarer[133] = rarer[133] === 126 ? 0 : 126
swapped.outputs[0] = { value: swapped.outputs[0].value, script: rarer }
const r14 = await walk(phoenix.outpoint, { tx: { [hatchId]: swapped.hex() } })
ok(r14.result === 'not proved' && /does not hash to its id/.test(r14.reason ?? ''),
   `★★★ the phoenix given a rarer first trait, its transaction's content swapped under its real id, so its real proof fits: ${r14.reason ?? r14.result}`)
const realScript = toHex(hatchTx.outputs[0].script)
const r15 = await walk(phoenix.outpoint, {}, toHex(rarer))
const r15b = await walk(phoenix.outpoint, {}, realScript)
ok(r15.result === 'not proved' && /is not this token: its script differs/.test(r15.reason ?? '') && r15b.result === 'proved' && r15b.steps === PS,
   `★★ a card whose record says a rarer trait than its token's on chain: ${r15.reason ?? r15.result}; with the script on chain, proved`)
const repId = theirEgg.outpoint.split(':')[0], rep = Tx.parse(V.seen.tx[repId])
const realEgg = rep.inputs[0], realEggId = toHex(reversed(realEgg.txid))
const eggScript = Tx.parse(V.seen.tx[realEggId]).outputs[realEgg.vout].script
const twin = new Tx(2, [{ txid: reversed(fromHex(coinOwner)), vout: Tx.parse(V.seen.tx[coinOwner]).outputs.findIndex((o) => o.script.length === 25), script: new Uint8Array(0), sequence: 0xffffffff }],
  [{ value: 1, script: eggScript }], 0)
const twinId = twin.txid()
const decoyed = Tx.parse(V.seen.tx[repId])
decoyed.inputs = [{ txid: reversed(fromHex(twinId)), vout: 0, script: realEgg.script, sequence: realEgg.sequence }, ...decoyed.inputs]
const decoyedId = decoyed.txid()
const r16 = await walk(`${decoyedId}:1`, { tx: { [twinId]: twin.hex(), [decoyedId]: decoyed.hex() } })
ok(r16.result === 'proved' && r16.steps === ES,
   `★★★ a genuine egg replicated with an exact copy of it, minted from a coin, spent first: proved through the real one, ${ES} steps (${r16.result}${r16.reason ? `: ${r16.reason}` : ''})`)
const onlyCopy = Tx.parse(V.seen.tx[repId])
onlyCopy.inputs[0] = { ...onlyCopy.inputs[0], txid: reversed(fromHex(twinId)), vout: 0 }
const onlyCopyId = onlyCopy.txid()
const r17 = await walk(`${onlyCopyId}:1`, { tx: { [twinId]: twin.hex(), [onlyCopyId]: onlyCopy.hex() } })
ok(r17.result === 'not proved' && /spends no foenxyz token/.test(r17.reason ?? ''), `★★ the copy replicated alone: ${r17.reason ?? r17.result}`)

console.log('6 · where a spend puts its token, for a card to follow it')
const out = (tx, id, vout) => JSON.stringify(W.tokenOutputsOf(tx, id, vout))
ok(out(rep, realEggId, realEgg.vout) === '[0,1]' && out(hatchTx, eggId, hatchTx.inputs[0].vout) === '[0]',
   `a replication puts tokens at outputs ${out(rep, realEggId, realEgg.vout)} (the egg back first), a hatch at ${out(hatchTx, eggId, hatchTx.inputs[0].vout)}`)
const burnt = Tx.parse(V.seen.tx[repId]), bc = Script.fromBinary(burnt.inputs[0].script).chunks
bc[at(bc, 'spend')] = { op: 1, data: Uint8Array.of(4) }; burnt.inputs[0].script = Script.toBinary(bc)
const coin = rep.inputs[1]
ok(out(burnt, realEggId, realEgg.vout) === '[]' && out(rep, toHex(reversed(coin.txid)), coin.vout) === '[]' && out(rep, hatchId, 0) === '[]',
   'none for a burn, for its own coin, or for an outpoint it does not spend')

console.log('7 · verified once, kept: a walk stops where a step is already kept')
const eggWalk = await walk(theirEgg.outpoint)
const kept = new Map(eggWalk.proved.map(([o, n]) => [o, n]))
const scriptOf = (o) => toHex(Tx.parse(V.seen.tx[o.split(':')[0]]).outputs[Number(o.split(':')[1])].script)
ok(eggWalk.result === 'proved' && kept.size === ES + 1 && kept.get(theirEgg.outpoint) === ES && kept.get(V.genesis) === 0,
   `★★ a proved walk gives back every outpoint on its path, each with its own steps (${kept.size}, the egg ${kept.get(theirEgg.outpoint)}, the genesis egg 0)`)
ok(eggWalk.proved.every(([o, , s]) => s === scriptOf(o)), "★★ …and each with the script it proved, so a record can be held to it")
const eggOfHatch = `${eggId}:${hatchTx.inputs[0].vout}`
const below = Object.keys(V.seen.tx).filter((id) => id !== hatchId && id !== eggId)
const known = new Map([[eggOfHatch, PS - 1]])
const r18 = await walk(phoenix.outpoint, { hide: below.filter((id) => id !== eggBorn), hideTx: [eggBorn] }, undefined, known)
ok(r18.result === 'proved' && r18.steps === PS && r18.missing.length === 0 && new Map(r18.proved.map(([o, n]) => [o, n])).get(phoenix.outpoint) === PS && !r18.proved.some(([o]) => o === eggOfHatch),
   `★★★ the phoenix, its egg's outpoint already kept: proved in ${PS} steps, no transaction below its egg read, only its hatch's egg's birth's proof asked (${r18.result}${r18.missing.length ? `; asked ${r18.missing.join(', ')}` : ''})`)
const r20 = await walk(phoenix.outpoint, { hide: Object.keys(V.seen.tx).filter((id) => id !== hatchId) }, toHex(hatchTx.outputs[0].script), new Map([[phoenix.outpoint, PS]]))
ok(r20.result === 'proved' && r20.steps === PS && r20.missing.length === 0, 'a card already kept as proved: its own script checked, nothing else read')

console.log("8 · the quick check: one step, by the walk's rules, and no more")
const quick = (outpoint, change, script) => {
  const c = chain(change)
  const asked = []
  const counted = (kind, f) => (key) => { asked.push(`${kind} ${key}`); return f(key) }
  const deps = { ...c.deps, getProof: counted('proof', c.deps.getProof),
    getBlockOf: counted('blockOf', c.deps.getBlockOf), getHeaderBytes: counted('headerBytes', c.deps.getHeaderBytes) }
  return W.quickFoenxyz(outpoint, deps, { genesis: V.genesis, script })
    .then((r) => ({ ...r, asked, missing: c.missing }), (e) => ({ result: 'threw', reason: e.message, asked, missing: c.missing }))
}
const q1 = await quick(phoenix.outpoint)
ok(q1.result === 'checked' && q1.missing.length === 0, `the hatched phoenix, one step: ${q1.result}`)
const q2 = await quick(V.genesis)
ok(q2.result === 'checked', `the genesis egg: ${q2.result}, no step`)
const q3 = await quick(`${fakeId}:0`, { tx: { [fakeId]: fake.hex() } })
ok(q3.result === 'not proved' && /spends no foenxyz token/.test(q3.reason ?? ''), `★★ a copy of the genesis egg minted from a coin, caught at one step: ${q3.reason ?? q3.result}`)
const q4 = await quick(`${plantedId}:2`, { tx: { [plantedId]: plantedHex } })
ok(q4.result === 'not proved' && /is not where a replication puts a token/.test(q4.reason ?? ''), `★★ a token's script planted in a spender's output, caught at one step: ${q4.reason ?? q4.result}`)
const q5 = await quick(phoenix.outpoint, {}, toHex(rarer))
ok(q5.result === 'not proved' && /its script differs/.test(q5.reason ?? ''), `★ a card whose record says a rarer trait, caught at one step: ${q5.reason ?? q5.result}`)
const q6 = await quick(phoenix.outpoint, { tx: { [hatchId]: swapped.hex() } })
ok(q6.result === 'not proved' && /does not hash to its id/.test(q6.reason ?? ''), `★ a transaction's content swapped under its real id, caught at one step: ${q6.reason ?? q6.result}`)
const copyOf = { tx: { [twin.txid()]: twin.hex(), [onlyCopy.txid()]: onlyCopy.hex() } }
const q7 = await quick(`${onlyCopy.txid()}:1`, copyOf)
const w7 = await walk(`${onlyCopy.txid()}:1`, copyOf)
ok(q7.result === 'checked' && w7.result === 'not proved',
   `★★★ one step proves nothing: a copy replicated from a twin minted from a coin passes one step (${q7.result}), and only the walk refuses it (${w7.reason ?? w7.result})`)
ok([q1, q2, q3, q4, q5, q6, q7].every((q) => q.asked.length === 0), `the quick check asks for no proof, header or block: ${[q1, q2, q3, q4, q5, q6, q7].flatMap((q) => q.asked).slice(0, 3).join(', ') || 'none'}`)

console.log(`\n${fail === 0 ? '✅' : '⚠'}  ${pass} passed · ${fail} failed   [foenxyz walk · replayed from the chain, every cheat built from real transactions]`)
process.exit(fail === 0 ? 0 : 1)
