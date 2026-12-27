// © 2026 sun-dive — Business Source License 1.1 (see LICENSE).
import { LockingScript, Script } from '../impl/js/script.mjs'
import { hexBytes, hexOf } from './bytes.js'
import { wireToTxid } from '../impl/js/signer.mjs'
import { verifyMerkleProof } from './tokenProtocol.js'

const parentIdOf = (input) =>
  input?.txid === undefined ? undefined : wireToTxid(input.txid)

const lockOf = (o) =>
  o === undefined ? undefined : LockingScript.fromBinary(o.script)
import { parseTokenScript, parseTemplateScript } from './tokenCodec.js'
import { parseEditionScript, buildHolderEditionScript } from './covenant.js'

export async function verifyTokenLineage(
  tokenTx,
  outputIndex,
  deps,
) {
  const tokenOut = tokenTx.outputs[outputIndex]
  const token = tokenOut ? parseTokenScript(lockOf(tokenOut)) : null
  if (token == null) return { valid: false, reason: 'output is not a PHAR LAP token' }
  const collectionId = token.fields.tx1Ref

  let tx1
  try {
    tx1 = await deps.getRawTransaction(collectionId)
  } catch {
    return { valid: false, reason: `cannot fetch collection TX1 ${collectionId.slice(0, 12)}…`, collectionId }
  }
  if (tx1.txid() !== collectionId) {
    return { valid: false, reason: 'fetched TX1 does not hash to the collection id — tampered collection anchor', collectionId }
  }
  const hasTemplate = tx1.outputs.some(o => parseTemplateScript(lockOf(o)) != null)
  if (!hasTemplate) {
    return { valid: false, reason: 'TX1 has no TEMPLATE output — invalid collection anchor', collectionId }
  }

  const input0 = tokenTx.inputs[0]
  const parentTxId = parentIdOf(input0)
  const parentVout = input0?.vout
  if (parentTxId == null || parentVout == null) {
    return { valid: false, reason: 'token tx has no input 0', collectionId }
  }

  let isGenesis
  try {
    const parentTx = await deps.getRawTransaction(parentTxId)
    const parentOut = parentTx.outputs[parentVout]
    const parentToken = parentOut ? parseTokenScript(lockOf(parentOut)) : null
    isGenesis = !(parentToken != null && parentToken.fields.tx1Ref === collectionId)
  } catch {
    return { valid: false, reason: 'cannot fetch immediate parent tx', collectionId }
  }

  if (deps.getProof != null && deps.chainTracker != null) {
    const proofTxId = isGenesis ? tokenTx.txid() : parentTxId
    const proof = await deps.getProof(proofTxId)
    if (proof != null) {
      const ok = await proof.verify(proofTxId, deps.chainTracker)
      if (!ok) {
        return { valid: false, reason: 'Merkle proof did not verify against the chain', collectionId, isGenesis }
      }
      return {
        valid: true,
        reason: isGenesis ? 'valid genesis token (confirmed)' : 'valid descendant token (parent confirmed)',
        collectionId,
        isGenesis,
      }
    }
    return {
      valid: true,
      reason: isGenesis ? 'valid genesis token (unconfirmed)' : 'valid descendant token (unconfirmed)',
      collectionId,
      isGenesis,
      unconfirmed: true,
    }
  }

  return {
    valid: true,
    reason: isGenesis ? 'valid genesis token (structure only)' : 'valid descendant token (structure only)',
    collectionId,
    isGenesis,
    unconfirmed: true,
  }
}

const bytesEqual = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

export async function verifyEditionCovenant(
  tokenTx,
  outputIndex,
  deps,
) {
  const lock = lockOf(tokenTx.outputs[outputIndex])
  const ed = lock != null ? parseEditionScript(lock) : null
  if (ed == null) return { valid: false, reason: 'output is not a PHAR LAP edition covenant' }
  const collectionId = ed.tx1RefHex

  let tx1
  try { tx1 = await deps.getRawTransaction(collectionId) }
  catch { return { valid: false, reason: `cannot fetch collection TX1 ${collectionId.slice(0, 12)}…`, collectionId } }
  let covenantHex = '', tokenName = ''
  for (const o of tx1.outputs) {
    const t = parseTemplateScript(lockOf(o))
    if (t != null) { covenantHex = t.fields.covenantScript; tokenName = t.fields.tokenName; break }
  }
  if (covenantHex === '') {
    return { valid: false, reason: 'TX1 has no covenant template — not a valid edition collection', collectionId }
  }

  let expected
  try {
    expected = buildHolderEditionScript(hexBytes(covenantHex), hexBytes(collectionId), hexBytes(ed.ownerPubKeyHex))
  } catch { return { valid: false, reason: 'collection template is malformed', collectionId, collectionName: tokenName } }
  const actual = lock.toBinary()
  if (!bytesEqual(expected, actual)) {
    return { valid: false, reason: 'covenant does NOT match this collection’s committed rules — possible counterfeit or altered fees', collectionId, collectionName: tokenName }
  }

  const in0 = tokenTx.inputs[0]
  const parentTxId = parentIdOf(in0)
  const isGenesis = parentTxId === collectionId
  return {
    valid: true,
    reason: isGenesis ? 'genuine genesis edition (covenant matches the collection’s committed rules)'
      : 'genuine edition (covenant matches the collection’s committed rules)',
    collectionId, collectionName: tokenName, isGenesis,
    publisherFeeSats: ed.terms.publisherFeeSats,
    holderFeeSats: ed.terms.holderFeeSats,
  }
}

const HISTORY_STEPS = 100000
const shortId = (id) => `${id.slice(0, 10)}…`
const EDITION_PUTS = { replicate: [0, 1], transfer: [0], burn: [] }
const SPEND_WORD = { replicate: 'a replication', transfer: 'a transfer', burn: 'a burn' }

function pushedBytes(chunk) {
  if (chunk == null) return null
  if (chunk.data != null) return Array.from(chunk.data)
  if (chunk.op === 0x00) return []
  if (chunk.op === 0x4f) return [0x81]
  if (chunk.op >= 0x51 && chunk.op <= 0x60) return [chunk.op - 0x50]
  return null
}

export function editionSpendOf(unlock) {
  let chunks
  try { chunks = Script.fromBinary(Uint8Array.from(unlock)).chunks } catch { return null }
  const b = pushedBytes(chunks?.[chunks.length - 2])
  if (b == null) return null
  if (b[0] === 2 && b.every((x, i) => i === 0 || x === 0)) return 'burn'
  return b.some((x, i) => (i === b.length - 1 ? (x & 0x7f) !== 0 : x !== 0)) ? 'transfer' : 'replicate'
}

function memberOf(out) {
  if (out == null) return null
  try {
    const lock = LockingScript.fromBinary(out.script)
    const ed = parseEditionScript(lock)
    if (ed != null) return { collectionId: ed.tx1RefHex, isEdition: true, ownerPubKeyHex: ed.ownerPubKeyHex, terms: ed.terms }
    const token = parseTokenScript(lock)
    return token == null ? null : { collectionId: token.fields.tx1Ref, isEdition: false }
  } catch { return null }
}

function templateOf(tx1) {
  for (const o of tx1.outputs) {
    try {
      const t = parseTemplateScript(lockOf(o))
      if (t != null) return t.fields
    } catch { }
  }
  return null
}

export async function verifyTokenHistory(tokenTx, outputIndex, deps, { known = null } = {}) {
  const tipId = tokenTx.txid()
  const tip = memberOf(tokenTx.outputs[outputIndex])
  if (tip == null) return { result: 'not proved', reason: `output ${outputIndex} of ${shortId(tipId)} is not a PHAR LAP token`, steps: 0, proved: [] }
  const { collectionId, isEdition } = tip
  const about = { collectionId, isEdition, ...(isEdition ? { terms: tip.terms } : {}) }
  const fail = (reason, steps, proved = []) => ({ result: 'not proved', reason, steps, proved, ...about })
  const read = new Map([[tipId, Promise.resolve(tokenTx)]])
  const txOf = (id) => {
    if (!read.has(id)) read.set(id, Promise.resolve().then(() => deps.getRawTransaction(id)).then((tx) => (tx.txid() === id ? tx : null)))
    return read.get(id)
  }
  const forged = (id) => `${shortId(id)}'s transaction does not hash to its id`

  const tx1 = await txOf(collectionId)
  if (tx1 == null) return fail(`its collection's TX1, ${forged(collectionId)}`, 0)
  const template = templateOf(tx1)
  if (template == null) return fail(`its collection's TX1, ${shortId(collectionId)}, carries no template`, 0)
  about.collectionName = template.tokenName
  if (isEdition && template.covenantScript === '') return fail(`its collection's TX1, ${shortId(collectionId)}, commits no covenant`, 0)

  function faultAt(tx, txid, vout) {
    const m = memberOf(tx.outputs[vout])
    if (m == null || m.collectionId !== collectionId || m.isEdition !== isEdition) return `output ${vout} of ${shortId(txid)} is not a token of its collection`
    if (!isEdition) return null
    let expected = null
    try { expected = buildHolderEditionScript(hexBytes(template.covenantScript), hexBytes(collectionId), hexBytes(m.ownerPubKeyHex)) } catch { }
    if (expected == null || hexOf(expected) !== hexOf(tx.outputs[vout].script)) return `output ${vout} of ${shortId(txid)} does not carry its collection's covenant`
    return null
  }

  const known0 = known?.(collectionId) ?? null
  const line = []
  let below = -1
  let txid = tipId, vout = outputIndex
  for (;;) {
    const at = `${txid}:${vout}`
    if (known0?.has(at)) { below = known0.get(at); break }
    if (line.length >= HISTORY_STEPS) return fail('it goes back further than the check follows', line.length)
    const tx = await txOf(txid)
    if (tx == null) return fail(forged(txid), line.length)
    const fault = faultAt(tx, txid, vout)
    if (fault != null) return fail(fault, line.length)
    const input = tx.inputs[0]
    if (input == null) return fail(`${shortId(txid)} spends nothing, so it does not go back to its collection's genesis`, line.length)
    line.push([txid, vout, tx])
    const parent = wireToTxid(input.txid)
    if (parent === collectionId) break
    const spend = isEdition ? editionSpendOf(input.script) : 'transfer'
    if (!(isEdition ? EDITION_PUTS[spend] ?? [] : [0]).includes(vout)) {
      return fail(`output ${vout} of ${shortId(txid)} is not where ${SPEND_WORD[spend] ?? 'its spend'} puts ${isEdition ? 'an edition' : 'a token'}`, line.length - 1)
    }
    txid = parent; vout = input.vout
  }

  async function inBlock(id) {
    const proof = await deps.getProof(id)
    if (proof == null) return 'waiting'
    if (proof.txId !== id) return `${shortId(id)}'s Merkle proof is another transaction's`
    if (!verifyMerkleProof(proof)) return `${shortId(id)}'s Merkle proof does not reach its block's root`
    const header = await deps.getHeader(proof.blockHeight)
    if (header?.merkleRoot !== proof.merkleRoot) return `${shortId(id)}'s Merkle root is not block ${proof.blockHeight}'s`
    return null
  }

  const proved = []
  let waiting = 0
  for (let k = line.length - 1; k >= 0; k--) {
    const [id, v, tx] = line[k]
    const own = await inBlock(id)
    if (own === 'waiting') { waiting++; continue }
    if (own != null) return fail(own, k, proved)
    if (waiting === 0) proved.push([`${id}:${v}`, below + line.length - k, hexOf(tx.outputs[v].script)])
  }
  const steps = below + line.length
  return waiting > 0 ? { result: 'waiting', steps, waiting, proved, ...about } : { result: 'proved', steps, proved, ...about }
}
