package simapp

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/blinklabs-io/gouroboros/ledger"
	core "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core"
	"github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/mithril"
	ct "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	"github.com/cosmos/ibc-go/v10/modules/core/exported"
	"github.com/fxamacker/cbor/v2"
	"github.com/shamaton/msgpack/v2"
	"github.com/stretchr/testify/require"
)

const (
	bootstrapEpoch   = 46
	finalEpoch       = 49
	priorCertificate = bootstrapEpoch - 2
	poolFour         = "44921f920beb69b40fcb97a91cfc228be016a23699aac5b3a78001c5"
	poolFive         = "565ffaa230a15de9de45a57b834fb337b5e272e12665b18b6284139b"
	poolTwo          = "6850bd92327f2a35834ab2d2cf7403868d40a6fa99b6fc042d27d38e"
)

type observedPoint struct {
	Height, Slot uint64
	Hash         string
	State        nodeState
	// Count canonical blocks by issuer in the current and five preceding epochs.
	Production map[string][6]uint64
}

func (p observedPoint) productionBits(pool string) uint8 {
	counts := p.Production[pool]
	var bits uint8
	for i, count := range counts[1:] {
		if count != 0 {
			bits |= 1 << i
		}
	}
	if counts[0] != 0 {
		bits |= 32
	}
	return bits
}

type nodeStake struct {
	Active uint64 // stakeSet
	Mark   uint64 // stakeMark
}

type caribicHistory struct {
	Genesis struct {
		SystemStart                            time.Time
		EpochLength, SlotLength, SecurityParam uint64
		SlotsPerKESPeriod, MaxKESEvolutions    uint64
		ActiveSlotsCoeff                       float64
	}
	VRF          map[string]string
	EpochRows    map[uint64]map[string]nodeStake
	Points       []observedPoint
	Certificates []json.RawMessage // starts one certificate before bootstrap
	Blocks       [][]byte
}

func (c caribicHistory) weights(t *testing.T, epoch uint64) map[string]uint64 {
	t.Helper()
	rows := c.EpochRows[epoch]
	require.Len(t, rows, 5)
	amounts := map[string]uint64{}
	for pool, stake := range rows {
		amounts[string(unhex(t, pool))] = stake.Active
	}
	return amounts
}

func (c caribicHistory) bootstrap(t *testing.T) []byte {
	t.Helper()
	base := c.Points[0]
	n := base.State.nonce(t)
	bindings := map[string]obj{}
	for pool, vrf := range c.VRF {
		bits := base.productionBits(pool)
		bindings[string(unhex(t, pool))] = obj{"stable": []any{unhex(t, vrf), 0, base.State.OCertCounters[pool], bits & 31, bits&32 != 0}}
	}
	g := c.Genesis
	require.Equal(t, 0.05, g.ActiveSlotsCoeff)
	require.Equal(t, uint64(2160), g.SecurityParam)
	require.Equal(t, uint64(432000), g.EpochLength)
	require.Equal(t, uint64(1), g.SlotLength)
	require.Equal(t, uint64(bootstrapEpoch), base.Slot/g.EpochLength)
	pools, _ := registry(t, c.weights(t, bootstrapEpoch), bindings)
	init := checkpointState(checkpoint{
		Height: base.Height, Slot: base.Slot, Hash: unhex(t, base.Hash), Nonce: n.Epoch,
		ActiveDen: 20, MaxKES: g.MaxKESEvolutions,
	}, bootstrapEpoch, pools)
	rules := init["rules"].(obj)
	rules["start_ns"] = g.SystemStart.UnixNano()
	rules["epoch_slots"] = g.EpochLength
	rules["first_slot"] = bootstrapEpoch * g.EpochLength
	rules["kes_slots"] = g.SlotsPerKESPeriod
	// Conway freezes its candidate nonce 4k/f slots before the epoch ends.
	rules["window"] = 4 * g.SecurityParam * 20
	init["nonce"] = obj{"epoch": n.Epoch, "candidate": n.Candidate, "evolving": n.Evolving, "last_block": n.LastBlock, "last_epoch": n.LastEpoch}
	// Pin the prior certificate independently of the table being verified.
	require.Equal(t, "a0d75dca8c5f2e3cf556b45ee2f459a58828329104947367fb2ce382894d5148", fmt.Sprintf("%x", sha256.Sum256(c.Certificates[0])))
	anchor, err := mithril.StakeAnchor(c.Certificates[0], bootstrapEpoch-1)
	require.NoError(t, err)
	init["anchor"] = anchorState(anchor)
	init["certificate"], _, _ = project(t, c.Certificates[1])
	return encode(t, init)
}

// Read back the committed snapshot, including the counters and stake stored
// separately from the nonce state. Five bindings fit on one registry page.
func (c caribicHistory) check(t *testing.T, a *app, id string, p observedPoint) {
	t.Helper()
	height := ct.NewHeight(0, p.Height)
	require.Equal(t, height, a.client(t, id).LatestHeight)
	timestamp, err := a.module.TimestampAtHeight(a.ctx, id, height)
	require.NoError(t, err)
	require.Equal(t, uint64(c.Genesis.SystemStart.UnixNano())+p.Slot*1e9, timestamp)
	kv := a.clients.ClientStore(a.ctx, id)
	key := fmt.Sprintf("snapshot/%d", p.Height)
	var snapshot storedSnapshot
	require.NoError(t, msgpack.Unmarshal(kv.Get([]byte(key+"/0")), &snapshot))
	require.Equal(t, p.Height, snapshot.Point.Height)
	require.Equal(t, p.State.LastSlot, p.Slot)
	require.Equal(t, p.Slot, snapshot.Point.Slot)
	require.Equal(t, unhex(t, p.Hash), snapshot.Point.Hash)
	epoch := p.Slot / c.Genesis.EpochLength
	require.Equal(t, epoch, snapshot.Point.Epoch)
	require.Equal(t, p.State.nonce(t), snapshot.Nonce, "height %d", p.Height)
	page := fmt.Sprintf("registry/%x/0", kv.Get([]byte(key+"/bindings")))
	keys := cbor.NewDecoder(bytes.NewReader(kv.Get([]byte(page))))
	rows := cbor.NewDecoder(bytes.NewReader(kv.Get([]byte(key + "/rows/0"))))
	counters := map[string]uint64{}
	amounts := map[string]uint64{}
	for range 5 {
		var pool, vrf []byte
		var counter, amount uint64
		require.NoError(t, keys.Decode(&pool))
		var first, retirement *uint64
		require.NoError(t, keys.Decode(&first))
		require.NotNil(t, first)
		require.Zero(t, *first, "all five producers are genesis pools")
		require.NoError(t, keys.Decode(&retirement))
		require.Nil(t, retirement)
		require.NoError(t, keys.Decode(&vrf))
		name := hex.EncodeToString(pool)
		require.Equal(t, c.VRF[name], hex.EncodeToString(vrf))
		for range 3 {
			require.NoError(t, keys.Skip())
		}
		require.NoError(t, rows.Decode(&counter))
		var bits uint8
		require.NoError(t, rows.Decode(&bits))
		require.Equal(t, p.productionBits(name), bits, "production through height %d for pool %s", p.Height, name)
		require.NoError(t, rows.Decode(&amount))
		require.NoError(t, rows.Skip()) // credit numerator
		require.NoError(t, rows.Skip()) // credit denominator
		counters[name] = counter
		amounts[string(pool)] = amount
	}
	require.Equal(t, p.State.OCertCounters, counters)
	require.Equal(t, c.weights(t, epoch), amounts)
}

func (c caribicHistory) installNext(t *testing.T, a *app, id string, epoch uint64, observation []byte) {
	t.Helper()
	rejectUpdate(t, a, id, observation, "missing certified epoch table")
	install := func(e uint64) []byte {
		rows, _ := table(t, c.weights(t, e))
		return encode(t, obj{"stake": obj{"rows": rows}})
	}
	next := install(epoch + 1)
	rejectUpdate(t, a, id, next, "missing certificate")
	proof, _, _ := project(t, c.Certificates[epoch-priorCertificate])
	require.NoError(t, a.update(id, certMsg(t, proof)))
	require.Equal(t, 1, a.stats.Queries)
	rejectUpdate(t, a, id, install(epoch), "stake table differs")
	require.NoError(t, a.update(id, next))
}

type replayStep struct {
	point       observedPoint
	Time        time.Time
	Observation []byte
	headers     int
	certify     uint64
}

// Use identical settlement windows in the v10 and Injective hosts. The
// host clock follows the latest descendant needed across all windows.
func (c caribicHistory) steps(t *testing.T, mode string) []replayStep {
	var steps []replayStep
	require.Len(t, c.Points, 79) // bootstrap and 78 independently observed checkpoints
	require.Len(t, c.Blocks, 306)
	require.Equal(t, uint64(6526), c.Points[0].Height)
	require.Len(t, c.VRF, 5)
	var headers [][]byte
	var issuers []string
	var slots []uint64
	var hot []byte
	var rotated, redelegated bool
	for i, raw := range c.Blocks {
		var fields []cbor.RawMessage
		require.NoError(t, cbor.Unmarshal(raw, &fields))
		require.Len(t, fields, 5)
		var header ledger.BabbageBlockHeader
		require.NoError(t, cbor.Unmarshal(fields[0], &header))
		require.Equal(t, c.Points[0].Height+uint64(i+1), header.BlockNumber())
		// Bind the replay to the actual redelegation in the captured chain.
		if header.BlockNumber() == 6637 {
			var txs []cbor.RawMessage
			require.NoError(t, cbor.Unmarshal(fields[1], &txs))
			require.Len(t, txs, 1)
			require.Equal(t, "b408f1b777676c23b19e0dcb68952aa920dcca833cb66e3de81907237b96a220", hex.EncodeToString(hash(txs[0])))
			redelegated = true
		}
		headers = append(headers, fields[0])
		slots = append(slots, header.SlotNumber())
		pool := hex.EncodeToString(header.IssuerVkey().Hash().Bytes())
		issuers = append(issuers, pool)
		// Pool four rotated its KES key while the client was running.
		if pool == poolFour {
			op := header.Body.OpCert
			if op.SequenceNumber == 0 {
				hot = op.HotVkey
			} else {
				require.NotEmpty(t, hot)
				require.NotEqual(t, hot, op.HotVkey)
				rotated = true
			}
		}
	}
	require.True(t, rotated)
	require.True(t, redelegated)
	require.Len(t, c.Certificates, finalEpoch-priorCertificate)
	require.Len(t, c.EpochRows, 4)
	for e := uint64(bootstrapEpoch + 1); e <= finalEpoch; e++ {
		for pool, stake := range c.EpochRows[e] {
			require.Equal(t, c.EpochRows[e-1][pool].Mark, stake.Active)
		}
	}
	// The 10,000 ADA delegation becomes active at pool five and then
	// moves to pool two. Net stake also includes rewards, deposits and fees.
	require.Greater(t, c.EpochRows[48][poolFive].Active, c.EpochRows[47][poolFive].Active+9_000_000_000)
	require.Greater(t, c.EpochRows[48][poolFive].Active, c.EpochRows[49][poolFive].Active+9_000_000_000)
	require.Greater(t, c.EpochRows[49][poolTwo].Active, c.EpochRows[48][poolTwo].Active+9_000_000_000)
	// The two operators used new certificates in different epochs.
	require.Zero(t, c.Points[0].State.OCertCounters[poolFive])
	require.Zero(t, c.Points[0].State.OCertCounters[poolFour])
	last := c.Points[len(c.Points)-1]
	require.Equal(t, uint64(6808), last.Height)
	require.Equal(t, uint64(1), last.State.OCertCounters[poolFive])
	require.Equal(t, uint64(1), last.State.OCertCounters[poolFour])
	base := c.Points[0]
	ready := uint64(bootstrapEpoch)
	cursor, tail := 0, 0
	for _, p := range c.Points[1:] {
		end := int(p.Height - base.Height)
		require.Greater(t, end, cursor)
		require.LessOrEqual(t, end+24, len(headers))
		seen := map[string]bool{}
		need := end
		for need < len(headers) && (need-end < 24 || len(seen) < 5) {
			seen[issuers[need]] = true
			need++
		}
		require.Len(t, seen, 5)
		tail = max(tail, need)
		now := c.Genesis.SystemStart.Add(time.Duration(slots[tail-1]+1) * time.Second)
		blocks := c.Blocks[cursor:end]
		if mode == "opening" {
			var compact [][]byte
			for _, raw := range blocks {
				opening, err := core.EncodeBlockOpening(raw)
				require.NoError(t, err)
				compact = append(compact, opening)
			}
			blocks = compact
		}
		msg := encode(t, obj{"observe": obj{"blocks": blocks, "headers": headers[end:need]}})
		step := replayStep{point: p, Time: now, Observation: msg, headers: need - cursor}
		if slots[need-1]/c.Genesis.EpochLength > ready {
			step.certify = ready
			ready++
		}
		steps = append(steps, step)
		cursor = end
	}
	require.Equal(t, len(c.Blocks), tail)
	require.Equal(t, uint64(finalEpoch), ready)
	require.Equal(t, ready, slots[cursor-1]/c.Genesis.EpochLength)
	return steps
}

func TestCaribicEpochs(t *testing.T) {
	var c caribicHistory
	readGzip(t, "testdata/caribic.json.gz", &c)
	for _, mode := range []string{"raw", "opening"} {
		t.Run(mode, func(t *testing.T) {
			a := newApp(t)
			code := a.store(t, "v2")
			base := c.Points[0]
			a.ctx = a.ctx.WithBlockTime(c.Genesis.SystemStart.Add(time.Duration(base.Slot+1) * time.Second))
			a.stats = counters{}
			id := a.create(t, code, base.Height, c.bootstrap(t), make([]byte, 32))
			require.Equal(t, 1, a.stats.Queries)
			c.check(t, a, id, base)
			for _, step := range c.steps(t, mode) {
				a.ctx = a.ctx.WithBlockHeight(a.ctx.BlockHeight() + 1).WithBlockTime(step.Time)
				require.Equal(t, exported.Active, a.module.Status(a.ctx, id), "before %d", step.point.Height)
				if step.certify != 0 {
					c.installNext(t, a, id, step.certify, step.Observation)
				}
				require.NoError(t, a.update(id, step.Observation), "height %d", step.point.Height)
				require.Equal(t, step.headers, a.stats.Queries)
				c.check(t, a, id, step.point)
			}
			require.Equal(t, exported.Active, a.module.Status(a.ctx, id))
			t.Logf("height %d, %d checkpoints, %d headers", c.Points[len(c.Points)-1].Height, len(c.Points)-1, len(c.Blocks))
		})
	}
}
