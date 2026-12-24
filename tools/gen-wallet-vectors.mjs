// © 2026 sun-dive — Business Source License 1.1 (see LICENSE).
/**
 * Records the wallet's test data from this wallet's own code. Each recipe takes the chosen inputs a data file
 * holds (keys, amounts, texts, fake funding coins), runs this repository's code on them, and writes what it
 * produces. Nothing else is consulted: the data is a frozen record of what this code does, so a later change
 * to any byte fails its test.
 *
 *   node tools/gen-wallet-vectors.mjs [name ...]            report, for each output, whether it matches the file
 *   node tools/gen-wallet-vectors.mjs --write [name ...]    write the files
 *
 * A recipe reads its inputs from `test/<name>-vectors.json`, or from `--from <dir>` where an older file of the
 * same layout holds them. ⚠ The data stays local (test/*-vectors.json is not committed).
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { sha256 } from '../vendor/noble-hashes/sha2.js'
import { toSeed } from '../impl/js/bip39.mjs'
import { fromSeed } from '../impl/js/bip32.mjs'
import { wifEncode, p2pkhAddress } from '../impl/js/address.mjs'
import { publicKey, sign } from '../impl/js/ecdsa.mjs'
import { toHex, fromHex } from '../impl/js/bytes.mjs'
import { Signer, wireToTxid } from '../impl/js/signer.mjs'
import { Tx } from '../impl/js/transaction.mjs'
import * as P from '../src/payment.js'
import * as CB from '../src/collectionBuilder.js'
import * as MB from '../src/messageBuilder.js'
import * as PV from '../src/preview.js'
import * as PR from '../src/profile.js'
import * as TR from '../src/transfer.js'
import * as PT from '../src/pushtx.js'
import * as CV from '../src/covenant.js'
import * as PD from '../src/pushDrop.js'
import * as CC from '../src/contentCrypto.js'
import * as MC from '../src/messageCodec.js'
import * as DS from '../src/discussion.js'
import * as EB from '../src/editionBuilder.js'
import * as AG from '../src/airgap.js'
import * as BC from '../src/bundleCovenant.js'
import { encrypt as eciesEncrypt, decrypt as eciesDecrypt, encryptToSelf } from '../impl/js/ecies.mjs'
import { preimage, SIGHASH } from '../impl/js/transaction.mjs'
import { Script, LockingScript } from '../impl/js/script.mjs'
import { hash160 } from '../impl/js/bip32.mjs'
import { p2pkhScript } from '../impl/js/address.mjs'
import { txidToWire } from '../impl/js/signer.mjs'
import { execFileSync } from 'node:child_process'

const fundingOf = (list) => list.map((f) => ({ utxo: { txId: f.txId, outputIndex: f.outputIndex, satoshis: f.satoshis, script: '' } }))
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]))

/** A network that serves the given coins, keeps what is broadcast, and answers for it (as the tests' own). */
function net(fundings, { only } = {}) {
  const sent = [], byId = new Map(), heights = new Map()
  let h = 800000
  return {
    sent, byId,
    async getUtxos() { return fundings.map((f) => ({ ...f, script: '' })) },
    async getSourceTransaction(id) { const t = byId.get(id); if (!t) throw new Error(`no tx ${id}`); return t },
    async broadcast(hex) { const t = Tx.parse(hex); sent.push(hex); byId.set(t.txid(), t); heights.set(t.txid(), h++); return t.txid() },
    registerPendingTx() {},
    async getAddressHistory(a) { return only != null && a !== only ? [] : [...heights].map(([txId, blockHeight]) => ({ txId, blockHeight })) },
    async getFullAddressHistory() { return [...heights].map(([txId, blockHeight]) => ({ txId, blockHeight })) },
    async getRecentTxIdsForAddress() { return [] },
    async getUnspentByScriptHash(sh) { return [...byId.values()].filter((x) => x.outputs.some((o) => EB.wocScriptHash(Array.from(o.script)) === sh)).map((x) => ({ txId: x.txid() })) },
  }
}

const hexOf = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const bytesOf = (h) => Array.from(fromHex(h))
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const JUDGE = join(ROOT, '..', 'jetmora', 'basic', 'test', 'spend-sv.php')
/** jetmora's SV interpreter, the judge the foenxyz tests use: each case is { tx, input, lock, amount, unlock }. */
const judge = (cases) => {
  if (!existsSync(JUDGE)) throw new Error(`jetmora's judge is not at ${JUDGE}`)
  return JSON.parse(execFileSync('php', [JUDGE, 'judge'], { input: JSON.stringify(cases), maxBuffer: 1 << 28 }).toString())
}

/** Message parts as JSON: bytes as hex. */
const partOut = (p) => (p.kind === 'file' ? { ...p, bytes: hexOf(p.bytes) } : p.kind === 'key' ? { ...p, key: hexOf(p.key) } : p.kind === 'fileRef' ? { ...p, sha256: hexOf(p.sha256) } : p)
const partIn = (p) => (p.kind === 'file' ? { ...p, bytes: bytesOf(p.bytes) } : p.kind === 'key' ? { ...p, key: bytesOf(p.key) } : p.kind === 'fileRef' ? { ...p, sha256: bytesOf(p.sha256) } : p)

/** The funding a fixed transaction was built from, found by building it with this code until the bytes agree. */
async function fundingThatRebuilds(hex, build, tries) {
  const t = Tx.parse(hex), at = { txId: wireToTxid(t.inputs[0].txid), outputIndex: t.inputs[0].vout }
  const out = t.outputs.reduce((a, o) => a + o.value, 0)
  for (const sats of tries(out)) {
    let r
    try { r = await build([{ utxo: { ...at, satoshis: sats, script: '' } }]) } catch { continue }
    if (r.tx.hex() === hex) return { ...at, satoshis: sats }
  }
  throw new Error('no funding rebuilds that transaction with this code')
}
const near = (out) => [Math.ceil(out / 1000) * 1000, Math.ceil(out / 10000) * 10000, ...Array.from({ length: 3001 }, (_, f) => out + f)]

const TEST = join(dirname(fileURLToPath(import.meta.url)), '..', 'test')
const args = process.argv.slice(2)
const write = args.includes('--write')
const fromAt = args.indexOf('--from')
const FROM = fromAt >= 0 ? args[fromAt + 1] : TEST
const names = args.filter((a, i) => !a.startsWith('--') && (fromAt < 0 || i !== fromAt + 1))

const OWN = (what) => `${what}, produced by this wallet's own code (tools/gen-wallet-vectors.mjs) and frozen: a change to any byte fails its test.`

/** Each recipe: the file it reads its inputs from (under FROM), and how to make the record from them. */
const RECIPES = {
  address: {
    from: ['address-vectors.json'],
    async make(old) {
      const path = old.path
      const vectors = old.vectors.map((v) => {
        const node = fromSeed(toSeed(v.mnemonic, v.passphrase)).derive(path)
        const key32 = fromHex(node.k.toString(16).padStart(64, '0')), pub = publicKey(node.k)
        return { mnemonic: v.mnemonic, passphrase: v.passphrase, wif: wifEncode(key32, true), pub: toHex(pub), address: p2pkhAddress(pub) }
      })
      return { _: OWN('Keys at one path from BIP-39 mnemonics: each WIF, public key and address'), path, vectors }
    },
    outputs: (rec) => rec.vectors.flatMap((v, i) => [[`vectors[${i}].wif`, v.wif], [`vectors[${i}].pub`, v.pub], [`vectors[${i}].address`, v.address]]),
  },
  signature: {
    from: ['signature-vectors.json'],
    async make(old) {
      const random = old.random.slice(0, 100).map((r) => ({
        priv: r.priv, msg: r.msg, der: toHex(sign(BigInt('0x' + r.priv), sha256(fromHex(r.msg)), { lowS: true })),
      }))
      return { _: OWN('Low-S ECDSA signatures of SHA-256 digests, one per private key and message'), random }
    },
    outputs: (rec) => rec.random.map((r, i) => [`random[${i}].der`, r.der]),
  },
  payment: {
    from: ['payment-vectors.json'],
    async make(old) {
      const key = Signer.fromPrivateKey(fromHex(old.key)), vectors = []
      for (const v of old.vectors) {
        const r = await P.buildPaymentTx({ key, toAddress: v.toAddress, amountSats: v.amountSats, sendMax: v.sendMax, funding: fundingOf(v.funding) })
        vectors.push({ ...pick(v, ['name', 'toAddress', 'amountSats', 'sendMax', 'funding']), hex: r.tx.hex(), txId: r.txId, sentSats: r.sentSats, changeVout: r.changeVout, changeSats: r.changeSats })
      }
      return { _: OWN('Payments, built from one key and fixed coins'), key: old.key, toKey: old.toKey, vectors }
    },
    outputs: (rec) => rec.vectors.flatMap((v, i) => ['hex', 'txId', 'sentSats', 'changeVout', 'changeSats'].map((k) => [`vectors[${i}].${k}`, v[k]])),
  },
  builder: {
    from: ['builder-vectors.json'],
    async make(old) {
      const key = Signer.fromPrivateKey(fromHex(old.key)), vectors = []
      for (const v of old.vectors) {
        if (v.mintCount != null) {
          const r = await CB.buildGenesisTx({ key, funding: fundingOf(v.funding), tx1Id: v.tx1Id, mintCount: v.mintCount, stateData: v.stateData })
          vectors.push({ ...pick(v, ['name', 'tx1Id', 'mintCount', 'stateData', 'funding']), hex: r.tx.hex(), tx2Id: r.tx2Id, tokenVouts: r.tokenVouts, changeVout: r.changeVout, changeSats: r.changeSats })
        } else {
          const file = v.file && { mimeType: v.file.mimeType, fileName: v.file.fileName, fileBytes: Array.from(fromHex(v.file.fileBytesHex)) }
          const r = await CB.buildTemplateTx({ key, funding: fundingOf(v.funding), template: v.template, ...(file ? { file } : {}) })
          vectors.push({ ...pick(v, ['name', 'template', 'file', 'funding']), hex: r.tx.hex(), tx1Id: r.tx1Id, changeVout: r.changeVout, changeSats: r.changeSats })
        }
      }
      return { _: OWN('A collection\'s template transactions and its genesis, built from one key and fixed coins'), key: old.key, vectors }
    },
    outputs: (rec) => rec.vectors.flatMap((v, i) => ['hex', 'tx1Id', 'tx2Id', 'tokenVouts', 'changeVout', 'changeSats'].filter((k) => k in v && !(k === 'tx1Id' && v.mintCount != null)).map((k) => [`vectors[${i}].${k}`, v[k]])),
  },
  'message-tx': {
    from: ['message-tx-vectors.json'],
    async make(old) {
      const key = Signer.fromPrivateKey(fromHex(old.key)), cases = []
      for (const c of old.cases) {
        const r = await MB.buildMessageTx({ key, funding: fundingOf(c.funding), recipientPubKeyHex: old.recipientPub, envelope: old.envelope, ...c.opts })
        cases.push({ name: c.name, funding: c.funding, opts: c.opts, hex: r.tx.hex(), messageVout: r.messageVout, notifyVout: r.notifyVout, changeVout: r.changeVout, changeSats: r.changeSats })
      }
      return { _: OWN('Message transactions for one fixed envelope'), key: old.key, recipientPub: old.recipientPub, envelope: old.envelope, cases }
    },
    outputs: (rec) => rec.cases.flatMap((c, i) => ['hex', 'messageVout', 'notifyVout', 'changeVout', 'changeSats'].map((k) => [`cases[${i}].${k}`, c[k]])),
  },
  preview: {
    from: ['preview-vectors.json'],
    async make(old) {
      const key = Signer.fromPrivateKey(fromHex(old.key)), p = net(old.funding)
      const txId = await PV.publishPreview(p, key, old.collectionId, { mimeType: old.clip.mimeType, bytes: old.clipBytes })
      return { _: OWN('A preview clip\'s transaction'), ...pick(old, ['key', 'collectionId', 'clip', 'clipBytes', 'funding']), hex: p.sent[0], txId, maxPreviewBytes: PV.MAX_PREVIEW_BYTES }
    },
    outputs: (rec) => ['hex', 'txId', 'maxPreviewBytes'].map((k) => [k, rec[k]]),
  },
  profile: {
    from: ['profile-vectors.json'],
    async make(old) {
      const key = Signer.fromPrivateKey(fromHex(old.key)), cases = []
      for (const c of old.cases) {
        const p = net(c.funding, { only: key.address() })
        const profile = c.profile.avatar ? { alias: c.profile.alias, avatar: { mimeType: c.profile.avatar.mimeType, bytes: old.avatar } } : { alias: c.profile.alias }
        const txId = await PR.publishProfile(p, key, profile)
        cases.push({ name: c.name, funding: c.funding, profile: c.profile, hex: p.sent[0], txId })
      }
      return { _: OWN('Profile transactions: an alias, with and without an avatar'), key: old.key, avatar: old.avatar, cases }
    },
    outputs: (rec) => rec.cases.flatMap((c, i) => ['hex', 'txId'].map((k) => [`cases[${i}].${k}`, c[k]])),
  },
  transfer: {
    from: ['transfer-vectors.json'],
    async make(old) {
      const key = Signer.fromPrivateKey(fromHex(old.key))
      const g0 = Tx.parse(old.genesisHex)
      const genesisFunding = old.genesisFunding ?? { txId: wireToTxid(g0.inputs[0].txid), outputIndex: g0.inputs[0].vout, satoshis: 100000 }
      const built = await CB.buildGenesisTx({ key, funding: fundingOf([genesisFunding]), tx1Id: old.tx1, mintCount: 1, stateData: 'beef' })
      const genesis = built.tx, cases = []
      for (const c of old.cases) {
        const r = await TR.buildTransferTx({ key, tokenOutputIndex: 0, tokenSourceTx: genesis, recipientPubKeyHex: old.recipientPub, funding: fundingOf(c.funding), ...c.opts })
        cases.push({ name: c.name, funding: c.funding, opts: c.opts, hex: r.tx.hex(), recipientVout: r.recipientVout, notifyVout: r.notifyVout,
          publisherNotifyVout: r.publisherNotifyVout, changeVout: r.changeVout, changeSats: r.changeSats, tokenFields: r.tokenFields })
      }
      const p = net(old.wrapper.funding)
      p.byId.set(genesis.txid(), genesis)
      const w = await TR.createTransfer(p, key, { tokenTxId: genesis.txid(), tokenOutputIndex: 0, recipientPubKeyHex: old.recipientPub })
      return { _: OWN('Token transfers, from a genesis this code also builds'), ...pick(old, ['key', 'recipientPub', 'publisherPub', 'tx1']),
        genesisFunding, genesisHex: genesis.hex(), cases, wrapper: { funding: old.wrapper.funding, hex: p.sent[0], txId: w.txId } }
    },
    outputs: (rec) => [['genesisHex', rec.genesisHex], ...rec.cases.flatMap((c, i) => ['hex', 'recipientVout', 'notifyVout', 'publisherNotifyVout', 'changeVout', 'changeSats', 'tokenFields']
      .map((k) => [`cases[${i}].${k}`, c[k]])), ['wrapper.hex', rec.wrapper.hex], ['wrapper.txId', rec.wrapper.txId]],
  },
  pushtx: {
    from: ['pushtx-vectors.json'],
    async make(old) {
      const h = (a) => toHex(Uint8Array.from(a)), flat = (ops) => h(ops.flatMap((o) => [o.op, ...(o.data ?? [])]))
      const c = PT.pushTxConstants()
      const key = Signer.fromPrivateKey(fromHex('88'.repeat(32)))
      const lockOf = { toBinary: () => Array.from(key.lockingScript()) }
      const base = {
        sourceTXID: 'aa'.repeat(31) + '01', sourceOutputIndex: 1, sourceSatoshis: 5000, transactionVersion: 2, subscript: lockOf,
        outputs: [{ satoshis: 900, lockingScript: lockOf }], inputSequence: 0xffffffff, lockTime: 0,
      }
      const O = { sourceTXID: 'bb'.repeat(31) + '02', sourceOutputIndex: 3, sequence: 0xfffffffe }
      return {
        _: OWN('OP_PUSH_TX constants, script fragments, push encodings, preimages and the holder edition script'),
        constants: { Qbytes: h(c.Qbytes), rDerInt: h(c.rDerInt), raLE: h(c.raLE), nLE: h(c.nLE), kInvLE: h(c.kInvLE), scope: c.scope },
        pushData: old.pushData.map((v) => { const x = PT.pushData(Array(v.n).fill(0xab)); return { n: v.n, op: x.op, len: (x.data ?? []).length } }),
        reverse4: PT.reverseBytesOps(4).map((o) => o.op),
        verifyOps: flat(PT.pushTxVerifyOps(c)), checkOps: flat(PT.pushTxCheckOps(c)),
        preimage1: h(PT.pushTxPreimage({ ...base, inputIndex: 0 })),
        preimage2: h(PT.pushTxPreimage({ ...base, inputIndex: 1, otherInputs: [O] })),
        preimage3: h(PT.pushTxPreimage({ ...base, inputIndex: 0, otherInputs: [O] })),
        holderScript: h(CV.buildHolderEditionScript([], Array.from({ length: 32 }, (_, i) => i), Array.from(key.publicKey()))),
      }
    },
    outputs: (rec) => [...Object.keys(rec.constants).map((k) => [`constants.${k}`, rec.constants[k]]),
      ...rec.pushData.flatMap((v, i) => [[`pushData[${i}].op`, v.op], [`pushData[${i}].len`, v.len]]),
      ...['reverse4', 'verifyOps', 'checkOps', 'preimage1', 'preimage2', 'preimage3', 'holderScript'].map((k) => [k, rec[k]])],
  },
  pushdrop: {
    from: ['pushdrop-vectors.json'],
    async make(old) {
      const vectors = old.vectors.map((v) => {
        const lock = PD.lock(v.pub, v.fields.map(bytesOf)), d = PD.decode(lock)
        return { name: v.name, pub: v.pub, fields: v.fields, script: lock.toHex(), decodedPub: d.pubKeyHex, decodedFields: d.fields.map((f) => hexOf(f)) }
      })
      return { _: OWN('PushDrop locking scripts for a key and a set of fields, and what each decodes to'), vectors }
    },
    outputs: (rec) => rec.vectors.flatMap((v, i) => ['script', 'decodedPub', 'decodedFields'].map((k) => [`vectors[${i}].${k}`, v[k]])),
  },
  ecies: {
    from: ['ecies-vectors.json'],
    async make(old) {
      const senderPriv = BigInt('0x' + old.senderPriv), recipPub = fromHex(old.recipientPub), senderPub = fromHex(old.senderPub)
      const vectors = []
      for (const v of old.vectors) vectors.push({ name: v.name, plain: v.plain, cipher: toHex(await eciesEncrypt(fromHex(v.plain), recipPub, senderPriv)) })
      return {
        _: OWN('Two-party encrypted messages, and one to self'),
        _format: 'BIE1 | AES-128-CBC(iv=SHA512(S)[0:16], key=SHA512(S)[16:32], PKCS#7) | HMAC-SHA256(SHA512(S)[32:64], magic||ciphertext), where S = compressed(theirPub x ourPriv)',
        ...pick(old, ['senderPriv', 'senderPub', 'recipientPriv', 'recipientPub', 'thirdPriv', 'thirdPub']), vectors,
        selfPlain: old.selfPlain, selfCipher: toHex(await encryptToSelf(fromHex(old.selfPlain), senderPriv, senderPub)),
      }
    },
    outputs: (rec) => [...rec.vectors.map((v, i) => [`vectors[${i}].cipher`, v.cipher]), ['selfCipher', rec.selfCipher]],
  },
  aesgcm: {
    from: ['aesgcm-vectors.json'],
    async make(old) {
      const vectors = [], wrapped = []
      for (const v of old.vectors) vectors.push({ name: v.name, key: v.key, plain: v.plain, cipher: hexOf(await CC.encryptContent(bytesOf(v.plain), bytesOf(v.key))) })
      for (const w of old.wrapped) wrapped.push({ K: w.K, salt: w.salt, wrapped: hexOf(await CC.wrapContentKey(bytesOf(w.K), bytesOf(w.salt))) })
      return { _: OWN('Content ciphertexts and wrapped content keys, each with a fresh random IV'), _framing: '[32-byte IV][ciphertext][16-byte auth tag]', vectors, wrapped }
    },
    outputs: (rec) => [...rec.vectors.map((v, i) => [`vectors[${i}].cipher`, v.cipher]), ...rec.wrapped.map((w, i) => [`wrapped[${i}].wrapped`, w.wrapped])],
  },
  message: {
    from: ['message-vectors.json'],
    async make(old) {
      const recipPriv = BigInt('0x' + old.recipientPriv), senderPriv = BigInt('0x' + old.senderPriv)
      const recipPub = fromHex(old.recipientPub), senderPub = fromHex(old.senderPub)
      const vectors = []
      for (const v of old.vectors) {
        const env = fromHex(v.envelope), flags = env[1], encrypted = (flags & 0x01) !== 0
        if ((flags & 0x02) !== 0) throw new Error(`${v.name}: a compressed envelope, which this recipe does not rebuild`)
        const parts = v.parts != null ? v.parts.map(partIn) : MC.decodeParts(Array.from(encrypted ? await eciesDecrypt(env.subarray(35), recipPriv, senderPub) : env.subarray(35)))
        const payload = Uint8Array.from(MC.encodeParts(parts))
        const body = encrypted ? await eciesEncrypt(payload, recipPub, senderPriv) : payload
        vectors.push({ name: v.name, opts: v.opts, parts: parts.map(partOut), envelope: toHex(Uint8Array.from([MC.ENVELOPE_VERSION, flags, ...senderPub, ...body])) })
      }
      return { _: OWN('Envelopes in the older part order (the alias first, a timestamp or none), which the codec still opens'),
        ...pick(old, ['senderPriv', 'senderPub', 'recipientPriv', 'recipientPub']), vectors }
    },
    outputs: (rec) => rec.vectors.map((v, i) => [`vectors[${i}].envelope`, v.envelope]),
  },
  discussion: {
    from: ['discussion-vectors.json'],
    async make(old) {
      const key = Signer.fromPrivateKey(fromHex(old.key)), c = old.collectionId, t = old.birthTxId
      const derive = {
        nodeFeed: hexOf(DS.nodeFeedHash160(c, t, 1)), nodeFeed0: hexOf(DS.nodeFeedHash160(c, t, 0)), rootFeed: hexOf(DS.rootFeedHash160(c)),
        downFeed: hexOf(DS.downFeedHash160(c, t, 1)), rootDown: hexOf(DS.rootDownFeedHash160(c)), nodeRef: DS.nodeRef(c, t, 1),
      }
      const realNow = Date.now, cases = []
      Date.now = () => old.now
      try {
        for (const k of old.cases) {
          const p = net(k.funding)
          await DS.postToNodeFeed(p, key, {
            feedHash160: DS.nodeFeedHash160(c, t, 1), ref: DS.nodeRef(c, t, 1), text: old.text, senderAlias: old.senderAlias,
            downBreadcrumbs: k.downBreadcrumbs.map(bytesOf),
          })
          cases.push({ name: k.name, funding: k.funding, downBreadcrumbs: k.downBreadcrumbs, hex: p.sent[0] })
        }
      } finally { Date.now = realNow }
      return { _: OWN('Discussion feed derivations and posts, the send time pinned to `now`'), ...pick(old, ['key', 'collectionId', 'birthTxId', 'now', 'text', 'senderAlias']), derive, cases }
    },
    outputs: (rec) => [...Object.keys(rec.derive).map((k) => [`derive.${k}`, rec.derive[k]]), ...rec.cases.map((k, i) => [`cases[${i}].hex`, k.hex])],
  },
  airgap: {
    from: ['airgap-vectors.json'],
    async make(old) {
      const owner = Signer.fromPrivateKey(fromHex(old.ownerKey)), publisher = Signer.fromPrivateKey(fromHex(old.publisherKey))
      const terms = { ...old.terms, publisherPubKeyHash: bytesOf(old.terms.publisherPubKeyHash) }
      const tx1Ref = old.tx1Ref ?? CV.parseEditionScript(LockingScript.fromBinary(Tx.parse(old.genesisHex).outputs[old.editionVout].script)).tx1RefHex
      const buildGenesis = (funding) => EB.buildEditionGenesisTx({ key: publisher, funding, tx1Ref, terms, ownerPubKey: Array.from(owner.publicKey()), mintCount: 1 })
      const genesisFunding = old.genesisFunding ?? await fundingThatRebuilds(old.genesisHex, buildGenesis, near)
      const genesis = (await buildGenesis(fundingOf([genesisFunding]))).tx
      const ed = { txId: genesis.txid(), outputIndex: old.editionVout, satoshis: old.terms.tokenSats, lockBytes: Array.from(genesis.outputs[old.editionVout].script), sourceTx: genesis }
      const coin = (sats, marker) => new Tx(1, [], [{ value: sats, script: owner.lockingScript() }, { value: 0, script: Uint8Array.of(0x6a, 0x01, marker) }], 0)
      const coins = old.coins ?? { transfer: { satoshis: 200000, marker: 0x34 }, payment: { satoshis: 150000, marker: 0x35 } }
      const paid = (k) => { const src = coin(coins[k].satoshis, coins[k].marker); return { src, entry: { txId: src.txid(), outputIndex: 0, satoshis: coins[k].satoshis } } }
      const tp = paid('transfer'), pp = paid('payment')
      const payTo = old.payTo ?? (({ toAddress, amountSats }) => ({ toAddress, amountSats }))(AG.decodeAirgapRequest(old.payment.request).payment)
      const requests = {
        burn: AG.encodeAirgapRequest(AG.buildAirgapRequest('burn', ed)),
        transfer: AG.encodeAirgapRequest(AG.buildAirgapRequest('transfer', ed, { newOwnerPubKeyHex: old.recipientPub, funding: [{ utxo: { ...tp.entry, script: '' }, sourceTx: tp.src }] })),
        payment: AG.encodeAirgapRequest(AG.buildAirgapPaymentRequest({ ...payTo, funding: [{ utxo: { ...pp.entry, script: '' }, sourceTx: pp.src }] })),
      }
      const signed = {}
      for (const [k, req] of Object.entries(requests)) signed[k] = await AG.signAirgapRequest(AG.decodeAirgapRequest(req), owner)
      return {
        _: OWN('Air-gap requests the watch side writes, and the transactions the offline signer returns for them'),
        ...pick(old, ['ownerKey', 'publisherKey', 'recipientPub', 'terms']), tx1Ref, genesisFunding, genesisHex: genesis.hex(), editionVout: old.editionVout, coins, payTo,
        burn: { request: requests.burn, txId: signed.burn.txId, rawTx: signed.burn.rawTx },
        transfer: { request: requests.transfer, funding: [tp.entry], txId: signed.transfer.txId, rawTx: signed.transfer.rawTx },
        payment: { request: requests.payment, funding: [pp.entry], txId: signed.payment.txId, rawTx: signed.payment.rawTx },
      }
    },
    outputs: (rec) => [['genesisHex', rec.genesisHex], ...['burn', 'transfer', 'payment'].flatMap((k) => ['request', 'txId', 'rawTx'].map((f) => [`${k}.${f}`, rec[k][f]])),
      ['transfer.funding', rec.transfer.funding], ['payment.funding', rec.payment.funding]],
  },
  bundle: {
    from: ['bundle-vectors.json'],
    async make(old) {
      const keyOf = (h) => Signer.fromPrivateKey(fromHex(h))
      const holder = keyOf(old.holderKey), newOwner = keyOf(old.newOwnerKey), attacker = keyOf(old.attackerKey)
      const payees = (n) => old.payeeKeys.slice(0, n).map((k, i) => ({ pubKeyHash: Array.from(hash160(keyOf(k).publicKey())), feeSats: 1000 * (i + 1) }))
      const lockFor = (n) => BC.buildBundleLock({ manifestRef: old.manifestRef, ownerPubKey: Array.from(holder.publicKey()), payees: payees(n), tokenSats: old.bond })
      const srcTxId = old.valid.srcTxId, change = { value: 500, script: Array.from(newOwner.lockingScript()) }
      /** A resale of the bundle to the new owner, its outputs as given, signed by the holder and unlocked as the covenant asks. */
      function resale(n, payOuts) {
        const lockBytes = lockFor(n).toBinary()
        const sp = new Tx(2, [{ txid: txidToWire(srcTxId), vout: 0, script: new Uint8Array(0), sequence: 0xffffffff }], [
          { value: old.bond, script: Uint8Array.from(BC.swapBundleOwner(Array.from(lockBytes), Array.from(newOwner.publicKey()))) },
          ...payOuts.map((p) => ({ value: p.value, script: p.script })), { value: change.value, script: Uint8Array.from(change.script) },
        ], 0)
        const introspection = preimage(sp, 0, lockBytes, old.bond, CV.EDITION_SCOPE)
        const ownerSig = holder.signInput(sp, 0, lockBytes, old.bond, SIGHASH.ALL_FORKID)
        const unlock = Script.toBinary(BC.bundleTransferUnlockChunks({
          newOwnerPubKey: Array.from(newOwner.publicKey()), ownerSig: Array.from(ownerSig),
          change: CV.serializeOutput(change.value, change.script), preimage: Array.from(introspection),
        }).map((c) => ({ op: c.op, data: c.data === undefined ? undefined : Uint8Array.from(c.data) })))
        sp.inputs[0].script = unlock
        return { sp, lockHex: toHex(lockBytes), spendHex: sp.hex(), unlockHex: toHex(unlock), introspectionHex: toHex(introspection), ownerSigHex: toHex(ownerSig) }
      }
      const honest = (n) => payees(n).map((p) => ({ value: p.feeSats, script: p2pkhScript(Uint8Array.from(p.pubKeyHash)) }))
      const three = honest(3)
      const made = {
        valid: resale(3, three), validN1: resale(1, honest(1)), validN5: resale(5, honest(5)),
        dropped: resale(3, three.slice(0, 2)),
        underpaid: resale(3, [{ ...three[0], value: three[0].value - 1 }, ...three.slice(1)]),
        redirected: resale(3, [{ ...three[0], script: attacker.lockingScript() }, ...three.slice(1)]),
      }
      const verdicts = judge(Object.values(made).map((m) => ({ tx: m.spendHex, input: 0, lock: m.lockHex, amount: old.bond, unlock: m.unlockHex })))
      const names = Object.keys(made), accepted = Object.fromEntries(names.map((k, i) => [k, verdicts[i].ok === true]))
      const rec = (k, fields) => ({ ...pick(made[k], fields), accepted: accepted[k] })
      return {
        _: OWN('Bundle covenant scripts and resales, each resale judged by jetmora\'s SV interpreter (`accepted`)'),
        ...pick(old, ['holderKey', 'newOwnerKey', 'attackerKey', 'manifestRef', 'bond', 'payeeKeys']),
        payees: payees(3).map((p) => ({ pubKeyHash: hexOf(p.pubKeyHash), feeSats: p.feeSats })), ownerOffset: BC.BUNDLE_OWNER_OFFSET,
        locks: Object.fromEntries([1, 3, 5].map((n) => [n, lockFor(n).toHex()])),
        valid: { srcTxId, ...rec('valid', ['lockHex', 'spendHex', 'unlockHex', 'introspectionHex', 'ownerSigHex']) },
        validN1: rec('validN1', ['lockHex', 'spendHex', 'unlockHex']), validN5: rec('validN5', ['lockHex', 'spendHex', 'unlockHex']),
        dropped: rec('dropped', ['spendHex']), underpaid: rec('underpaid', ['spendHex']), redirected: rec('redirected', ['spendHex']),
      }
    },
    outputs: (rec) => [...rec.payees.map((p, i) => [`payees[${i}].pubKeyHash`, p.pubKeyHash]), ['ownerOffset', rec.ownerOffset],
      ...[1, 3, 5].map((n) => [`locks.${n}`, rec.locks[n]]),
      ...['lockHex', 'spendHex', 'unlockHex', 'introspectionHex', 'ownerSigHex'].map((k) => [`valid.${k}`, rec.valid[k]]),
      ...['valid', 'validN1', 'validN5', 'dropped', 'underpaid', 'redirected'].map((k) => [`${k}.accepted`, rec[k].accepted])],
  },
}

const valueAt = (obj, path) => path.split(/[.[\]]+/).filter(Boolean).reduce((o, k) => (o == null ? undefined : o[k]), obj)

let bad = 0
for (const name of names.length ? names : Object.keys(RECIPES)) {
  const r = RECIPES[name]
  if (r == null) { console.log(`✗ ${name}: no recipe`); bad++; continue }
  const file = r.from.map((f) => join(FROM, f)).find((f) => existsSync(f))
  if (file == null) { console.log(`⚪ ${name}: no file to read its inputs from`); continue }
  const old = JSON.parse(readFileSync(file, 'utf8'))
  const rec = await r.make(old)
  const outs = r.outputs(rec)
  const same = outs.filter(([path, v]) => JSON.stringify(valueAt(old, path)) === JSON.stringify(v)).length
  console.log(`${same === outs.length ? '✓' : '·'} ${name}: ${same} of ${outs.length} outputs match ${file.split('/').pop()}`)
  if (write) { writeFileSync(join(TEST, `${name}-vectors.json`), JSON.stringify(rec, null, 1) + '\n'); console.log(`  written test/${name}-vectors.json`) }
}
process.exit(bad ? 1 : 0)
