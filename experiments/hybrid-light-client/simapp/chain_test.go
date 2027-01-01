package simapp

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/kes"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/blinklabs-io/gouroboros/vrf"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril/mithriltest"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	commitment "github.com/cosmos/ibc-go/v10/modules/core/23-commitment/types"
	v2 "github.com/cosmos/ibc-go/v10/modules/core/23-commitment/types/v2"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
	ics23 "github.com/cosmos/ics23/go"
	"github.com/fxamacker/cbor/v2"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/blake2b"
)

func marshal(t *testing.T, v any) []byte {
	mode, err := cbor.CanonicalEncOptions().EncMode()
	require.NoError(t, err)
	b, err := mode.Marshal(v)
	require.NoError(t, err)
	return b
}

type producer struct {
	cold        ed25519.PrivateKey
	vrf, secret []byte
	signer      *kes.SecretKey
	hot         []byte
}

type chain struct {
	lottery              bool
	arbitraryEra         bool
	headerCount          int
	stakeTotal           uint64
	bodies               map[int][]byte
	genesis              [][]any
	genesisRoot          []byte
	nextRows             []obj
	rawCert              string
	witnesses            []ed25519.PrivateKey
	pools                []producer
	signers              *mithriltest.Network
	initial, cert, stake []byte
}

const offset = 160 * 129600

func signedChain(t *testing.T) chain { return chainWithPools(t, 12) }
func chainWithPools(t *testing.T, size int) chain {
	var f chain
	var err error
	f.signers, err = mithriltest.NewNetwork(100, 200, 300)
	require.NoError(t, err)
	bindings := map[string]obj{}
	var first string
	amounts := map[string]uint64{}
	c := loadBlocks(t).start
	c.Height, c.Slot, c.ActiveDen = 100, offset+34, 1
	for i := byte(0); i < 12; i++ {
		p := producer{cold: ed25519.NewKeyFromSeed(bytes.Repeat([]byte{i + 1}, 32))}
		p.vrf, p.secret, err = vrf.KeyGen(bytes.Repeat([]byte{i + 21}, 32))
		require.NoError(t, err)
		p.signer, p.hot, err = kes.KeyGen(6, bytes.Repeat([]byte{i + 41}, 32))
		require.NoError(t, err)
		id := ledger.IssuerVkey(p.cold.Public().(ed25519.PublicKey)).Hash().Bytes()
		digest := blake2b.Sum256(p.vrf)
		bindings[string(id)] = binding(digest[:], 0)
		if i == 0 {
			first = string(id)
		}
		amounts[string(id)] = 100
		f.pools = append(f.pools, p)
	}
	// Non-producing rows exercise the cost of carrying a registry across epochs.
	for i := len(bindings); i < size; i++ {
		id := hash(binary.BigEndian.AppendUint64(nil, uint64(i)))[:28]
		bindings[string(id)] = binding(hash(id), 0)
		amounts[string(id)] = 1
	}
	f.genesis, f.genesisRoot = registry(t, amounts, bindings)
	init := checkpointState(c, 7, f.genesis)
	r := init["rules"].(obj)
	r["first_slot"], r["epoch_slots"], r["window"] = offset, 40, 3
	init["nonce"].(obj)["last_epoch"] = bytes.Repeat([]byte{5}, 32)
	certify(t, init, f.signers, f.signers.Anchor(7), f.genesisRoot)
	f.initial = encode(t, init)
	amounts[first] = 200
	rows, root := table(t, amounts)
	f.nextRows = rows
	for _, amount := range amounts {
		f.stakeTotal += amount
	}
	f.stake = encode(t, obj{"stake": obj{"rows": rows}})
	f.rawCert, err = f.signers.StakeCertificate(7, f.signers, hex.EncodeToString(root))
	require.NoError(t, err)
	f.cert, _, _ = project(t, []byte(f.rawCert))
	return f
}

func (f chain) certificate(t *testing.T, root []byte) []byte {
	raw, err := f.signers.StakeCertificate(7, f.signers, hex.EncodeToString(root))
	require.NoError(t, err)
	msg, _, _ := project(t, []byte(raw))
	return msg
}

func hash(data []byte) []byte { h := blake2b.Sum256(data); return h[:] }

type history struct{ blocks, headers [][]byte }

// Produce signed headers independently with the native nonce functions. The
// candidate changes twice and then stops changing before slot 40.
func (f chain) history(t *testing.T, tx map[uint64]any, producers int, seq uint64) history {
	c := loadBlocks(t).start
	parent, nonce := c.Hash, c.Nonce
	evolving, candidate := nonce, nonce
	var out history
	slot := uint64(offset + 35)
	if f.lottery {
		slot = offset + 40
	}
	count := f.headerCount
	if count == 0 {
		count = 32
	}
	for i := 0; i < count; i++ {
		if slot == offset+40 {
			var err error
			nonce, err = core.CombinePraosNonces(candidate, bytes.Repeat([]byte{5}, 32))
			require.NoError(t, err)
		}
		p := f.pools[i%producers]
		var proof, output []byte
		for {
			seed, err := vrf.MkInputVrf(int64(slot), nonce)
			require.NoError(t, err)
			proof, output, err = vrf.Prove(p.secret, seed)
			require.NoError(t, err)
			if !f.lottery {
				break
			}
			weight := uint64(100)
			if i%producers == 0 {
				weight = 200
			}
			ok, err := core.IsPraosLeaderEligible(output, weight, f.stakeTotal, 1, 20)
			require.NoError(t, err)
			if ok {
				break
			}
			slot++
			require.Less(t, slot, uint64(offset+129600))
		}
		contribution, err := core.PraosNonceContribution(output)
		require.NoError(t, err)
		evolving, err = core.CombinePraosNonces(evolving, contribution)
		require.NoError(t, err)
		if slot < offset+37 {
			candidate = evolving
		}
		signable := binary.BigEndian.AppendUint64(bytes.Clone(p.hot), seq)
		signable = binary.BigEndian.AppendUint64(signable, 160)
		op := []any{p.hot, seq, 160, ed25519.Sign(p.cold, signable)}
		fields := []cbor.RawMessage{nil, {0x80}, {0x80}, {0xa0}, {0x80}}
		if source := f.bodies[i]; source != nil {
			// Preserve all four original body components. Sign a fresh header
			// over their commitment on the test chain.
			require.NoError(t, cbor.Unmarshal(source, &fields))
			require.Len(t, fields, 5)
		} else if i == 0 && tx != nil {
			fields[1] = marshal(t, []any{tx})
			ws := map[uint64]any{}
			if len(f.witnesses) > 0 {
				var keys []any
				for _, key := range f.witnesses {
					keys = append(keys, []any{[]byte(key.Public().(ed25519.PublicKey)), ed25519.Sign(key, hash(marshal(t, tx)))})
				}
				ws[0] = keys
			}
			fields[2] = marshal(t, []any{ws})
		}
		var combined []byte
		size := 0
		for _, field := range fields[1:] {
			combined = append(combined, hash(field)...)
			size += len(field)
		}
		values := []any{101 + i, slot, parent, []byte(p.cold.Public().(ed25519.PublicKey)), p.vrf, []any{output, proof}, size, hash(combined), op, []any{11, 0}}
		if f.arbitraryEra && slot >= offset+40 {
			// A hypothetical new signed header with the parent height.
			values[9] = []any{99, 0}
			values = append(values, 100+i)
		}
		body := marshal(t, values)
		sig, err := kes.Sign(p.signer, 0, body)
		require.NoError(t, err)
		fields[0] = marshal(t, []any{cbor.RawMessage(body), sig})
		parent = hash(fields[0])
		out.headers = append(out.headers, fields[0])
		raw, err := cbor.Marshal(fields)
		require.NoError(t, err)
		out.blocks = append(out.blocks, raw)
		slot++
	}
	return out
}

func (h history) observe(t *testing.T, start, end int) []byte {
	return encode(t, obj{"observe": obj{"blocks": h.blocks[start:end], "headers": h.headers[end : end+24]}})
}
func (h history) challenge(t *testing.T) []byte {
	return encode(t, obj{"challenge": obj{"base": 100, "blocks": h.blocks[:2], "headers": h.headers[2:26]}})
}

func (f chain) install(t *testing.T, a *app, id string) {
	require.NoError(t, a.update(id, certMsg(t, f.cert)))
	require.NoError(t, a.update(id, f.stake))
}

// Build the exact sparse proof consumed by the native client. Empty leaves
// have a zero hash. A nonempty leaf is bound to both the key and value.
func sparse(t *testing.T, key string, value []byte) ([]byte, []byte) {
	return sparsePath(t, key, value, func(int, uint64) []byte { return make([]byte, 32) })
}

func sparsePath(t *testing.T, key string, value []byte, sibling func(int, uint64) []byte) ([]byte, []byte) {
	k := []byte(key)
	d := sha256.Sum256(k)
	position := binary.BigEndian.Uint64(d[:8])
	e := &ics23.ExistenceProof{Key: k, Value: value}
	for i := 0; i < 64; i++ {
		op := &ics23.InnerOp{Hash: ics23.HashOp_SHA256, Prefix: []byte{1}}
		if position&1 == 0 {
			op.Suffix = sibling(i, position^1)
		} else {
			op.Prefix = append(op.Prefix, sibling(i, position^1)...)
		}
		e.Path = append(e.Path, op)
		position >>= 1
	}
	root, err := core.ComputeRootFromProofPath(k, value, e.Path)
	require.NoError(t, err)
	p := &ics23.CommitmentProof{Proof: &ics23.CommitmentProof_Exist{Exist: e}}
	if len(value) == 0 {
		p.Proof = &ics23.CommitmentProof_Nonexist{Nonexist: &ics23.NonExistenceProof{Key: k, Left: e}}
	}
	proof := &commitment.MerkleProof{Proofs: []*ics23.CommitmentProof{p}}
	b, err := proof.Marshal()
	require.NoError(t, err)
	return root, b
}
func data(fields ...any) cbor.Tag { return cbor.Tag{Number: 121, Content: fields} }
func bridgeTx(t *testing.T, root, lane []byte) map[uint64]any {
	return bridgeLanes(t, root, [2][]byte{lane, make([]byte, 32)})
}

func bridgeLanes(t *testing.T, root []byte, lanes [2][]byte) map[uint64]any {
	type assets = map[cbor.ByteString]map[cbor.ByteString]uint64
	output := func(tokens assets, datum any) any {
		return map[uint64]any{0: append([]byte{0x70}, make([]byte, 28)...), 1: []any{2000000, tokens}, 2: []any{1, cbor.Tag{Number: 24, Content: marshal(t, datum)}}}
	}
	host := bytes.Repeat([]byte{1}, 28)
	policy := cbor.ByteString(bytes.Repeat([]byte{2}, 28))
	outs := []any{output(assets{cbor.ByteString(host): {"host": 1}}, data(data(0, root, 0, 0, 0, []uint64{}, 0), host, []byte{}, 0))}
	mint := assets{policy: {}}
	for i, r := range lanes {
		token, err := core.PacketLaneTokenName("transfer", "channel-0", uint32(i), 2)
		require.NoError(t, err)
		mint[policy][cbor.ByteString(token)] = 1
		outs = append(outs, output(assets{policy: {cbor.ByteString(token): 1}}, data([]byte("transfer"), []byte("channel-0"), i, 2, 0, r, 0, 0, 0, 0, 0, 0)))
	}
	return map[uint64]any{0: []any{[]any{make([]byte, 32), 0}}, 1: outs, 2: 0, 9: mint}
}

func path(key string) v2.MerklePath { return v2.NewMerklePath([]byte("ibc"), []byte(key)) }

func TestEpochAndSettlement(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v1")
	f := signedChain(t)
	create := func() string { return a.create(t, code, 100, f.initial, make([]byte, 32)) }
	id := create()
	require.Equal(t, exported.Active, a.module.Status(a.ctx, id))
	const packet = "commitments/ports/transfer/channels/channel-0/sequences/2"
	const receipt = "receipts/ports/transfer/channels/channel-0/sequences/1"
	const seq = "nextSequenceRecv/ports/transfer/channels/channel-0"
	root, hostProof := sparse(t, seq, marshal(t, 42))
	value := hash([]byte("packet"))
	lane, proof := sparse(t, packet, value)
	_, absence := sparse(t, receipt, nil)
	tx := bridgeTx(t, root, lane)
	h := f.history(t, tx, 12, 1)
	height := ct.NewHeight(0, 101)
	verify := func(value []byte, delay uint64) error {
		return a.module.VerifyMembership(a.ctx, id, height, delay, delay, proof, path(packet), value)
	}
	rejectUpdate(t, a, id, h.observe(t, 0, 1), "missing certified epoch table")
	rejectUpdate(t, a, id, f.stake, "missing certificate")
	require.NoError(t, a.update(id, certMsg(t, f.cert)))
	var wrong struct {
		Stake struct {
			Rows []struct {
				Pool   []byte `json:"pool"`
				Amount uint64 `json:"amount"`
			} `json:"rows"`
		} `json:"stake"`
	}
	require.NoError(t, json.Unmarshal(f.stake, &wrong))
	wrong.Stake.Rows[0].Amount++
	rejectUpdate(t, a, id, encode(t, wrong), "stake table differs")
	require.NoError(t, a.update(id, f.stake))
	rejectUpdate(t, a, id, f.history(t, tx, 12, 2).observe(t, 0, 1), "operational certificate sequence")
	rejectUpdate(t, a, id, f.history(t, tx, 1, 1).observe(t, 0, 1), "insufficient qualified")
	require.NoError(t, a.update(id, stage(t, h.blocks[0])))
	require.Error(t, verify(value, 0))
	require.Error(t, a.module.VerifyNonMembership(a.ctx, id, height, 0, 0, absence, path(receipt)))
	settle := func(digest []byte, n int) error {
		return a.update(id, encode(t, obj{"settle": obj{"candidate": digest, "headers": h.headers[1 : 1+n]}}))
	}
	require.Error(t, settle(hash(h.headers[1]), 24))
	require.Error(t, settle(hash(h.headers[0]), 23))
	require.NoError(t, settle(hash(h.headers[0]), 24))
	require.Equal(t, 24, a.stats.Queries)
	require.Equal(t, height, a.client(t, id).LatestHeight)
	a.checkConsensus(t, id, 101, root)
	ts, err := a.module.TimestampAtHeight(a.ctx, id, height)
	require.NoError(t, err)
	require.Equal(t, uint64(a.ctx.BlockTime().Add(-29*time.Second).UnixNano()), ts)
	require.Error(t, verify(value, 1))
	require.NoError(t, verify(value, 0))
	code = a.store(t, "v2")
	require.NoError(t, a.migrate(t, id, a.authority, code))
	require.NoError(t, verify(value, 0))
	require.Error(t, verify(hash(nil), 0))
	var merkle commitment.MerkleProof
	require.NoError(t, merkle.Unmarshal(proof))
	var ops []obj
	for _, op := range merkle.Proofs[0].GetExist().Path {
		ops = append(ops, obj{"prefix": hex.EncodeToString(op.Prefix), "suffix": hex.EncodeToString(op.Suffix)})
	}
	gateway := encode(t, obj{"proofs": []obj{{"exist": obj{"key": hex.EncodeToString([]byte(packet)), "value": hex.EncodeToString(value), "path": ops}}}})
	require.NoError(t, a.module.VerifyMembership(a.ctx, id, height, 0, 0, gateway, path(packet), value))
	require.Error(t, a.module.VerifyMembership(a.ctx, id, height, 0, 0, proof, v2.NewMerklePath([]byte("bad"), []byte(packet)), value))
	require.NoError(t, a.module.VerifyNonMembership(a.ctx, id, height, 0, 0, absence, path(receipt)))
	require.Error(t, a.module.VerifyNonMembership(a.ctx, id, height, 0, 0, absence, path(packet)))
	require.NoError(t, a.module.VerifyMembership(a.ctx, id, height, 0, 0, hostProof, path(seq), binary.BigEndian.AppendUint64(nil, 42)))
	a.ctx = a.ctx.WithBlockHeight(11).WithBlockTime(a.ctx.BlockTime().Add(time.Second))
	require.NoError(t, verify(value, 1))
	require.NoError(t, a.update(id, h.observe(t, 1, 6)))
	require.Equal(t, ct.NewHeight(0, 106), a.client(t, id).LatestHeight)
	require.NoError(t, verify(value, 0))
	rejectUpdate(t, a, id, h.challenge(t), "no settled conflict")
	fork := f.history(t, nil, 12, 1)
	bad := bytes.Clone(fork.headers[4])
	fork.headers[4][len(bad)-1] ^= 1
	rejectUpdate(t, a, id, fork.challenge(t), "native verification rejected")
	require.Equal(t, exported.Active, a.module.Status(a.ctx, id))
	fork.headers[4] = bad
	require.NoError(t, a.update(id, encode(t, obj{"stage": obj{"base": 100, "blocks": fork.blocks[:1]}})))
	require.NoError(t, a.update(id, encode(t, obj{"extend": obj{"candidate": hash(fork.headers[0]), "blocks": fork.blocks[1:2]}})))
	evidence := obj{"candidate": hash(fork.headers[1]), "headers": fork.headers[2:26]}
	require.Error(t, a.update(id, encode(t, obj{"settle": evidence})))
	require.NoError(t, a.update(id, encode(t, obj{"challenge_staged": evidence})))
	require.Equal(t, exported.Frozen, a.module.Status(a.ctx, id))
	require.Error(t, verify(value, 0))
	rejectUpdate(t, a, id, h.observe(t, 6, 7), "not active")
	sub := create()
	f.install(t, a, sub)
	frozen := clientContents(a.clients.ClientStore(a.ctx, id))
	require.Error(t, a.clients.RecoverClient(a.ctx, id, sub))
	require.Equal(t, frozen, clientContents(a.clients.ClientStore(a.ctx, id)))
	require.NoError(t, a.update(sub, h.observe(t, 0, 7)))
	rollback := create()
	f.install(t, a, rollback)
	require.NoError(t, a.update(rollback, f.history(t, tx, 12, 0).observe(t, 0, 7)))
	require.ErrorContains(t, a.clients.RecoverClient(a.ctx, id, rollback), "counter regression")
	require.Equal(t, frozen, clientContents(a.clients.ClientStore(a.ctx, id)))
	require.NoError(t, a.clients.RecoverClient(a.ctx, id, sub))
	require.Equal(t, exported.Active, a.module.Status(a.ctx, id))
	require.Error(t, verify(value, 0))
	require.NoError(t, a.module.VerifyMembership(a.ctx, id, ct.NewHeight(0, 107), 0, 0, proof, path(packet), value))
	require.NoError(t, a.update(id, h.observe(t, 7, 8)))
}

func TestExpiryPruningAndCertificateConflict(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	f := signedChain(t)
	create := func() string { return a.create(t, code, 100, f.initial, make([]byte, 32)) }
	id, sub, expired := create(), create(), create()
	f.install(t, a, expired)
	private := a.clients.ClientStore(a.ctx, expired)
	require.True(t, private.Has([]byte("cert/1/8")))
	f.install(t, a, id)
	conflict := func(cert []byte) []byte {
		return encode(t, obj{"challenge_certificate": obj{"epoch": 7, "certificate": cert}})
	}
	rejectUpdate(t, a, id, conflict(f.cert), "identical certified message")
	require.NoError(t, a.update(id, conflict(f.certificate(t, hash(nil)))))
	require.Equal(t, exported.Frozen, a.module.Status(a.ctx, id))
	f.install(t, a, sub)
	h := f.history(t, nil, 12, 1)
	require.NoError(t, a.update(sub, h.observe(t, 0, 1)))
	prune := encode(t, obj{"prune": obj{"height": 100}})
	rejectUpdate(t, a, sub, prune, "retained proof still live")
	a.ctx = a.ctx.WithBlockTime(a.ctx.BlockTime().Add(48*time.Hour - 30*time.Second))
	require.Equal(t, exported.Expired, a.module.Status(a.ctx, expired))
	require.NoError(t, a.clients.RecoverClient(a.ctx, expired, sub))
	require.False(t, private.Has([]byte("cert/1/8")))
	require.False(t, private.Has([]byte("cert/1/8/0")))
	require.Equal(t, exported.Active, a.module.Status(a.ctx, expired))
	// Both the current and prepared epoch retain their signing context.
	rejectUpdate(t, a, expired, conflict(f.cert), "identical certified message")
	original := initialState(t, f.initial)["certificate"]
	originalChallenge := encode(t, obj{"challenge_certificate": obj{"epoch": 6, "certificate": original}})
	rejectUpdate(t, a, expired, originalChallenge, "identical certified message")
	require.NoError(t, a.update(sub, prune))
	// Another retained checkpoint still uses the same bootstrap certificate.
	rejectUpdate(t, a, sub, originalChallenge, "identical certified message")
	_, err := a.module.TimestampAtHeight(a.ctx, sub, ct.NewHeight(0, 100))
	require.Error(t, err)
	a.ctx = a.ctx.WithBlockTime(a.ctx.BlockTime().Add(time.Second))
	require.Equal(t, exported.Expired, a.module.Status(a.ctx, sub))
	rejectUpdate(t, a, sub, h.observe(t, 1, 2), "not active")
}

func TestMainnetLeaderCoefficient(t *testing.T) {
	f := signedChain(t)
	a := newApp(t)
	code := a.store(t, "v2")
	// Start just before the boundary with an already fixed candidate. Use
	// an exact 1/20 active slot coefficient and let Go select eligible slots.
	init := initialState(t, f.initial)
	rules := init["rules"].(obj)
	rules["first_slot"], rules["epoch_slots"], rules["window"] = offset+40-432000, 432000, 129600
	rules["active_den"] = 20
	id := a.create(t, code, 100, encode(t, init), make([]byte, 32))
	f.install(t, a, id)
	a.ctx = a.ctx.WithBlockTime(a.ctx.BlockTime().Add(9 * time.Hour))
	require.ErrorContains(t, a.update(id, f.history(t, nil, 12, 1).observe(t, 0, 1)), "ineligible producer")
	f.lottery = true
	h := f.history(t, nil, 12, 1)
	require.NoError(t, a.update(id, h.observe(t, 0, 1)))
	require.NoError(t, a.update(id, h.observe(t, 1, 2)))
}

func TestPoolCertificates(t *testing.T) {
	f := signedChain(t)
	a := newApp(t)
	code := a.store(t, "v2")
	id := a.create(t, code, 100, f.initial, make([]byte, 32))
	f.install(t, a, id)
	operator, owner := f.pools[0].cold, f.pools[1].cold
	poolID := func(key ed25519.PrivateKey) []byte {
		return ledger.IssuerVkey(key.Public().(ed25519.PublicKey)).Hash().Bytes()
	}
	registration := []any{3, poolID(operator), hash(f.pools[2].vrf), 0, 0, cbor.Tag{Number: 30, Content: []any{0, 1}}, make([]byte, 29), [][]byte{poolID(owner)}, []any{}, nil}
	tx := map[uint64]any{0: []any{}, 1: []any{}, 2: 0, 4: []any{registration}}
	f.witnesses = []ed25519.PrivateKey{operator}
	require.ErrorContains(t, a.update(id, stage(t, f.history(t, tx, 12, 1).blocks[0])), "missing pool operator or owner")
	f.witnesses = []ed25519.PrivateKey{operator, owner}
	h := f.history(t, tx, 12, 1)
	var fields []cbor.RawMessage
	require.NoError(t, cbor.Unmarshal(h.blocks[0], &fields))
	// The digest still matches the signed header. A registration requires
	// actual operator and owner signatures even when the body is compact.
	compact := []any{1, fields[0], fields[1], hash(fields[2]), hash(fields[3]), fields[4]}
	require.ErrorContains(t, a.update(id, stage(t, marshal(t, compact))), "missing pool witnesses")
	compact[3] = fields[2]
	registrationBlock := h.blocks[0]
	h.blocks[0] = marshal(t, compact)
	require.NoError(t, a.update(id, h.observe(t, 0, 1)))
	// New VRF bindings take effect through register, mark and effective
	// views. The old key still has to verify immediately after rollover.
	require.NoError(t, a.update(id, h.observe(t, 1, 6)))

	// A certificate in a later same-epoch block also needs a full
	// registry. A digest with the correct commitment cannot authorize it.
	f.bodies = map[int][]byte{6: registrationBlock}
	h = f.history(t, nil, 12, 1)
	id = a.create(t, code, 100, f.initial, make([]byte, 32))
	f.install(t, a, id)
	require.NoError(t, a.update(id, h.observe(t, 0, 6)))
	require.NoError(t, cbor.Unmarshal(h.blocks[6], &fields))
	compact = []any{1, fields[0], fields[1], hash(fields[2]), hash(fields[3]), fields[4]}
	h.blocks[6] = marshal(t, compact)
	require.ErrorContains(t, a.update(id, h.observe(t, 6, 7)), "pool certificate requires full registry")
	compact[3] = fields[2]
	h.blocks[6] = marshal(t, compact)
	require.NoError(t, a.update(id, h.observe(t, 6, 7)))
}

func TestSettlementNeedsEstablishedProducers(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	f := signedChain(t)
	h := f.history(t, nil, 12, 1)
	for _, kind := range []string{"new registration", "no completed epoch", "stale production"} {
		t.Run(kind, func(t *testing.T) {
			init := initialState(t, f.initial)
			for _, row := range init["pools"].([]any) {
				stable := row.([]any)[2].(obj)["stable"].([]any)
				switch kind {
				case "new registration":
					stable[1] = offset
				case "no completed epoch":
					stable[3] = 0
				case "stale production":
					stable[3] = 16
				}
			}
			id := a.create(t, code, 100, encode(t, init), make([]byte, 32))
			f.install(t, a, id)
			if kind == "stale production" {
				// With the oldest bit cleared, only the five producers of
				// the old-epoch prefix can qualify at the new anchor.
				require.NoError(t, a.update(id, h.observe(t, 0, 6)))
				require.Equal(t, ct.NewHeight(0, 106), a.client(t, id).LatestHeight)
				return
			} else {
				require.ErrorContains(t, a.update(id, h.observe(t, 0, 1)), "insufficient qualified")
			}
			require.Equal(t, ct.NewHeight(0, 100), a.client(t, id).LatestHeight)
		})
	}
}

// The retired pool is still in the effective and mark snapshots. The signed
// re-registration must preserve its age for all five producers to qualify.
func TestReRegistrationPreservesSlotZero(t *testing.T) {
	a := newApp(t)
	code := a.store(t, "v2")
	f := signedChain(t)
	operator := f.pools[0]
	id := ledger.IssuerVkey(operator.cold.Public().(ed25519.PublicKey)).Hash().Bytes()
	vrfHash := hash(operator.vrf)
	init := initialState(t, f.initial)
	found := false
	for _, row := range init["pools"].([]any) {
		fields := row.([]any)
		if fields[0] == base64.StdEncoding.EncodeToString(id) {
			found = true
			fields[2] = obj{"transition": obj{"effective": vrfHash, "mark": vrfHash, "first": 0, "history": 1}}
		}
	}
	require.True(t, found, "retired producer missing from bootstrap")
	client := a.create(t, code, 100, encode(t, init), make([]byte, 32))
	f.install(t, a, client)
	registration := []any{3, id, vrfHash, 0, 0, cbor.Tag{Number: 30, Content: []any{0, 1}}, make([]byte, 29), [][]byte{id}, []any{}, nil}
	tx := map[uint64]any{0: []any{}, 1: []any{}, 2: 0, 4: []any{registration}}
	f.witnesses = []ed25519.PrivateKey{operator.cold}
	h := f.history(t, tx, 5, 1)
	require.NoError(t, a.update(client, stage(t, h.blocks[0])))
	require.NoError(t, a.update(client, encode(t, obj{"settle": obj{"candidate": hash(h.headers[0]), "headers": h.headers[1:25]}})))
}
