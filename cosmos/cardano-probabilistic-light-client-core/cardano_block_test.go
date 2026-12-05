package probabilisticcore

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/blinklabs-io/gouroboros/cbor"
	"github.com/blinklabs-io/gouroboros/ledger"
	"github.com/blinklabs-io/gouroboros/ledger/common"
	"golang.org/x/crypto/blake2b"
)

func TestOperationalCertificateSignableBytesUsesCardanoLayout(t *testing.T) {
	hotVkey := make([]byte, ed25519.PublicKeySize)
	for idx := range hotVkey {
		hotVkey[idx] = byte(idx)
	}

	got := operationalCertificateSignableBytes(hotVkey, 0x01020304, 0x05060708)
	want := "000102030405060708090a0b0c0d0e0f" +
		"101112131415161718191a1b1c1d1e1f" +
		"0000000001020304" +
		"0000000005060708"
	if gotHex := hex.EncodeToString(got); gotHex != want {
		t.Fatalf("operational certificate signable mismatch: got %s want %s", gotHex, want)
	}
}

func TestVerifyOperationalCertificateAcceptsCardanoCliKnownAnswer(t *testing.T) {
	hotVkey, err := hex.DecodeString("4cd49bb05e9885142fe7af1481107995298771fd1a24e72b506a4d600ee2b312")
	if err != nil {
		t.Fatalf("decode hot KES key: %v", err)
	}
	coldVkey, err := hex.DecodeString("5a3d778e76741a009e29d23093cfe046131808d34d7c864967b515e98dfc3583")
	if err != nil {
		t.Fatalf("decode cold verification key: %v", err)
	}
	signature, err := hex.DecodeString("89fc9e9f551b2ea873bf31643659d049152d5c8e8de86be4056370bccc5fa62dd12e3f152f1664e614763e46eaa7a17ed366b5cef19958773d1ab96941442e0b")
	if err != nil {
		t.Fatalf("decode operational certificate signature: %v", err)
	}

	header := &ledger.BabbageBlockHeader{}
	copy(header.Body.IssuerVkey[:], coldVkey)
	header.Body.OpCert.HotVkey = hotVkey
	header.Body.OpCert.SequenceNumber = 0
	header.Body.OpCert.KesPeriod = 0
	header.Body.OpCert.Signature = signature

	sequenceNumber, err := verifyOperationalCertificate(header, 129600, 62)
	if err != nil {
		t.Fatalf("verify known-answer operational certificate: %v", err)
	}
	if sequenceNumber != 0 {
		t.Fatalf("sequence number mismatch: got %d want 0", sequenceNumber)
	}
}

func TestVerifyOperationalCertificateAcceptsValidKesWindowBoundaries(t *testing.T) {
	const (
		slotsPerKesPeriod = uint64(100)
		startKesPeriod    = uint32(10)
		maxKesEvolutions  = uint64(4)
		sequenceNumber    = uint32(7)
	)

	for _, currentKesPeriod := range []uint64{
		uint64(startKesPeriod),
		uint64(startKesPeriod) + maxKesEvolutions - 1,
	} {
		t.Run("period_"+strconv.FormatUint(currentKesPeriod, 10), func(t *testing.T) {
			header, _ := signedOperationalCertificateHeader(
				t,
				sequenceNumber,
				startKesPeriod,
				currentKesPeriod*slotsPerKesPeriod,
			)

			got, err := verifyOperationalCertificate(header, slotsPerKesPeriod, maxKesEvolutions)
			if err != nil {
				t.Fatalf("verifyOperationalCertificate: %v", err)
			}
			if got != uint64(sequenceNumber) {
				t.Fatalf("sequence number mismatch: got %d want %d", got, sequenceNumber)
			}
		})
	}
}

func TestVerifyOperationalCertificateRejectsOutsideKesWindow(t *testing.T) {
	const (
		slotsPerKesPeriod = uint64(100)
		startKesPeriod    = uint32(10)
		maxKesEvolutions  = uint64(4)
	)

	testCases := []struct {
		name             string
		currentKesPeriod uint64
		want             string
	}{
		{
			name:             "before start",
			currentKesPeriod: uint64(startKesPeriod) - 1,
			want:             "after current KES period",
		},
		{
			name:             "at expiry",
			currentKesPeriod: uint64(startKesPeriod) + maxKesEvolutions,
			want:             "operational certificate expired",
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			header, _ := signedOperationalCertificateHeader(
				t,
				7,
				startKesPeriod,
				tc.currentKesPeriod*slotsPerKesPeriod,
			)

			_, err := verifyOperationalCertificate(header, slotsPerKesPeriod, maxKesEvolutions)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}
}

func TestVerifyOperationalCertificateRejectsCertificateFieldForgery(t *testing.T) {
	const slotsPerKesPeriod = uint64(100)

	testCases := []struct {
		name   string
		mutate func(*ledger.BabbageBlockHeader)
	}{
		{
			name: "signature",
			mutate: func(header *ledger.BabbageBlockHeader) {
				header.Body.OpCert.Signature[0] ^= 0xff
			},
		},
		{
			name: "hot key",
			mutate: func(header *ledger.BabbageBlockHeader) {
				header.Body.OpCert.HotVkey[0] ^= 0xff
			},
		},
		{
			name: "sequence number",
			mutate: func(header *ledger.BabbageBlockHeader) {
				header.Body.OpCert.SequenceNumber++
			},
		},
		{
			name: "start period",
			mutate: func(header *ledger.BabbageBlockHeader) {
				header.Body.OpCert.KesPeriod--
			},
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			header, _ := signedOperationalCertificateHeader(t, 7, 10, 10*slotsPerKesPeriod)
			tc.mutate(header)

			_, err := verifyOperationalCertificate(header, slotsPerKesPeriod, 4)
			if err == nil || !strings.Contains(err.Error(), "cold-key signature is invalid") {
				t.Fatalf("expected invalid cold-key signature error, got %v", err)
			}
		})
	}
}

func TestVerifyOperationalCertificateRejectsInvalidParametersAndShapes(t *testing.T) {
	header, _ := signedOperationalCertificateHeader(t, 7, 10, 1_000)

	testCases := []struct {
		name   string
		mutate func(*ledger.BabbageBlockHeader)
		slots  uint64
		max    uint64
		want   string
	}{
		{
			name:   "zero slots per period",
			mutate: func(*ledger.BabbageBlockHeader) {},
			slots:  0,
			max:    4,
			want:   "slots per KES period",
		},
		{
			name:   "zero max evolutions",
			mutate: func(*ledger.BabbageBlockHeader) {},
			slots:  100,
			max:    0,
			want:   "max KES evolutions",
		},
		{
			name:   "unsupported max evolutions",
			mutate: func(*ledger.BabbageBlockHeader) {},
			slots:  100,
			max:    maxSupportedKesEvolutions + 1,
			want:   "max KES evolutions",
		},
		{
			name: "wrong hot key length",
			mutate: func(header *ledger.BabbageBlockHeader) {
				header.Body.OpCert.HotVkey = header.Body.OpCert.HotVkey[:31]
			},
			slots: 100,
			max:   4,
			want:  "hot KES key must be 32 bytes",
		},
		{
			name: "wrong signature length",
			mutate: func(header *ledger.BabbageBlockHeader) {
				header.Body.OpCert.Signature = header.Body.OpCert.Signature[:63]
			},
			slots: 100,
			max:   4,
			want:  "signature must be 64 bytes",
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			cloned := cloneOperationalCertificateHeader(header)
			tc.mutate(cloned)

			_, err := verifyOperationalCertificate(cloned, tc.slots, tc.max)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}
}

func TestVerifyNativeBlockAndHeaderCheckOperationalCertificateBeforeKes(t *testing.T) {
	header, _ := signedOperationalCertificateHeader(t, 7, 10, 1_000)
	header.Body.OpCert.Signature[0] ^= 0xff
	block := &ledger.BabbageBlock{BlockHeader: header}

	_, _, err := VerifyNativeHeader(header, make([]byte, 32), 100, 4, fullStakePraosParameters())
	if err == nil || !strings.Contains(err.Error(), "cold-key signature is invalid") {
		t.Fatalf("expected invalid header operational certificate error, got %v", err)
	}

	_, _, err = VerifyNativeBlock(block, make([]byte, 32), 100, 4, fullStakePraosParameters())
	if err == nil || !strings.Contains(err.Error(), "cold-key signature is invalid") {
		t.Fatalf("expected invalid operational certificate error, got %v", err)
	}
}

func TestVerifyNativeBlockReturnsErrorForMalformedKesSignature(t *testing.T) {
	header, _ := signedOperationalCertificateHeader(t, 7, 10, 1_000)
	header.Signature = []byte{0x01}
	block := &ledger.BabbageBlock{BlockHeader: header}

	valid, result, err := VerifyNativeBlock(block, make([]byte, 32), 100, 4, fullStakePraosParameters())
	if err == nil || !strings.Contains(err.Error(), "KES invalid") {
		t.Fatalf("expected recovered malformed KES signature error, got %v", err)
	}
	if valid {
		t.Fatal("malformed KES signature must not verify")
	}
	if len(result.VrfKey) != 0 || result.OperationalCertificateSequenceNumber != 0 {
		t.Fatalf("malformed KES signature returned verification result: %+v", result)
	}
}

func TestVerifyNativeBlockAndHeaderAcceptRealMainnetBabbageAndConwayBlocks(t *testing.T) {
	// These Apache-2.0 fixtures are real mainnet blocks from gouroboros testdata
	// at commit 11659ae4676150c105d83ca249e3c9de2d5669b2.
	testCases := []struct {
		name               string
		fixture            string
		epochNonce         string
		wantHeight         uint64
		wantSequenceNumber uint64
		leaderParameters   PraosLeaderEligibilityParameters
		testLowStake       bool
	}{
		{
			name:               "Babbage",
			fixture:            "testdata/babbage_block.hex",
			epochNonce:         "53606952e39eadd5eea559be517f9741c9538073e987ec1b7a6c7a05db6195d3",
			wantHeight:         7_981_223,
			wantSequenceNumber: 8,
			leaderParameters: PraosLeaderEligibilityParameters{
				StakeNumerator:        4_178_103_721_131,
				StakeDenominator:      5_019_556_879_197_493,
				ActiveSlotNumerator:   1,
				ActiveSlotDenominator: 20,
			},
			testLowStake: true,
		},
		{
			name:               "Conway",
			fixture:            "testdata/conway_block.hex",
			epochNonce:         "2479be89e3ed9eeb4f4e4e11f6851f3dfc460e68b67ae5f663676dbeb30d9831",
			wantHeight:         12_069_665,
			wantSequenceNumber: 24,
			leaderParameters:   fullStakePraosParameters(),
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			fixtureHex, err := os.ReadFile(tc.fixture)
			if err != nil {
				t.Fatalf("read block fixture: %v", err)
			}
			blockCbor, err := hex.DecodeString(strings.Join(strings.Fields(string(fixtureHex)), ""))
			if err != nil {
				t.Fatalf("decode block fixture: %v", err)
			}
			epochNonce, err := hex.DecodeString(tc.epochNonce)
			if err != nil {
				t.Fatalf("decode epoch nonce: %v", err)
			}
			block, err := DecodeLedgerBlock(blockCbor)
			if err != nil {
				t.Fatalf("decode ledger block: %v", err)
			}

			valid, result, err := VerifyNativeBlock(block, epochNonce, 129600, 62, tc.leaderParameters)
			if err != nil {
				t.Fatalf("verify native block: %v", err)
			}
			if !valid {
				t.Fatal("expected real mainnet block to pass native verification")
			}
			if block.BlockNumber() != tc.wantHeight {
				t.Fatalf("block height mismatch: got %d want %d", block.BlockNumber(), tc.wantHeight)
			}
			if result.OperationalCertificateSequenceNumber != tc.wantSequenceNumber {
				t.Fatalf(
					"operational certificate sequence mismatch: got %d want %d",
					result.OperationalCertificateSequenceNumber,
					tc.wantSequenceNumber,
				)
			}

			header, err := nativeBabbageHeader(block)
			if err != nil {
				t.Fatalf("get native header: %v", err)
			}
			headerValid, headerResult, err := VerifyNativeHeader(
				header,
				epochNonce,
				129600,
				62,
				tc.leaderParameters,
			)
			if err != nil {
				t.Fatalf("verify native header: %v", err)
			}
			if !headerValid {
				t.Fatal("expected real mainnet header to pass native verification")
			}
			if headerResult.OperationalCertificateSequenceNumber != tc.wantSequenceNumber {
				t.Fatalf(
					"header operational certificate sequence mismatch: got %d want %d",
					headerResult.OperationalCertificateSequenceNumber,
					tc.wantSequenceNumber,
				)
			}
			if !bytes.Equal(headerResult.VrfKey, result.VrfKey) {
				t.Fatal("full block and compact header returned different VRF keys")
			}

			if tc.testLowStake {
				lowStakeParameters := tc.leaderParameters
				lowStakeParameters.StakeNumerator = 1
				lowStakeParameters.StakeDenominator = 1_000_000_000_000

				valid, _, err = VerifyNativeBlock(block, epochNonce, 129600, 62, lowStakeParameters)
				if err == nil || !strings.Contains(err.Error(), "Praos leadership threshold not met") {
					t.Fatalf("expected low-stake full block to fail the Praos threshold, got valid=%t err=%v", valid, err)
				}
				headerValid, _, err = VerifyNativeHeader(header, epochNonce, 129600, 62, lowStakeParameters)
				if err == nil || !strings.Contains(err.Error(), "Praos leadership threshold not met") {
					t.Fatalf("expected low-stake compact header to fail the Praos threshold, got valid=%t err=%v", headerValid, err)
				}
			}
		})
	}
}

func TestDecodeAndVerifyPreprodBlock5183974(t *testing.T) {
	raw, err := os.ReadFile("testdata/preprod-block-5183974.cbor")
	if err != nil {
		t.Fatal(err)
	}
	block, err := DecodeLedgerBlock(raw)
	if err != nil {
		t.Fatal(err)
	}

	// Koios block_tx_info in tx_block_index order.
	wantHashes := []string{
		"f8fc2546a6da712a25c3ab5d12c030bc797d9d23eff06898d39813357bc72244",
		"4982bdbaf8a74f7ff88af29f275a50e9622747308da77e654bb157c3bb6d3070",
		"2c78213431d91d188d35b059110a04849aca0540427332f118df610b87ffa644",
		"f90dce5765108da976abdbb9fc618f9a6ffd9fa4d93b2f288eed1808545424c9",
		"5265897ba0b728b51e24d4083e02845b7eb302e1f57d0639bc3da07428f99848",
		"e0668752dd3870b6711c56a1488b5e1707887e0606b21a101c721619b5857148",
		"ab10a91f0dd0eb8ce540b548139dbaf6a9bd9ae72583d631f1bfba5fd42651b1",
		"3a612c04210774e3136553bf36e507c5826ffcf3d9d19e9f0a684bc63ecc57c2",
		"5e419cd4f24d2ece978a39bf009cfb0090bdc4ac5a9c13221172e0d5fa817fb3",
		"138c8d2c17a412552b2db43cb7461c1fec13a338e6eb138c7c5fc05f9e7d3098",
		"ad976cd4e970edbad99cd76f7cf9097f391b12fdb65e588fdbb1d35fb6a5d648",
		"92ec351c01643e63ad7da88c84b602914bf884bfd9600fc1bb3ea49613161c4c",
		"66ecad7fff6ebd07f2ab2718ca69c73bb92c1e93f392ae349e2959bb3bbb4b51",
		"dba9af517e1aaf95211d1ff6bd3f18105ef30ddb14bb9cfb3b65467d75bbb1a7",
		"f7d3e4ea452c047fa246b31ce5cfa0650a1f6fcfacc698e106857d605845521f",
		"074750a5a40bd4195966904a922184ccf34eae13668806230e6306843dd4291e",
		"7ca4c0e1e22229988a61767a1c1985f18ad432866cb1770700c57c2a36cd8f2f",
		"64e830287a52a0c34737c0015df718c6a74613e6217ecdbea488d83bc831c182",
		"4e66cde4e85e7288d1d4f7335fb0ff2e2cbcd6ffd7f909fc90b34e5e5256e51c",
		"ba89058012d7cd36d5b49c19a49cb8ebc5063d61231816c74b8013148e19e6cc",
		"6d49edbd5b57b6df01a9add4ae7fff315181b22ae766f25069058710c50e4540",
		"71a4bad537f5eaf8cb67c26b239e5f8e5ac5d8096fc522d80fbd625eefbd19a6",
		"d642e453c56d31d7c8c2f73fe160338d2a92a67fb1ed50b886849a34b6260385",
	}
	txs := block.Transactions()
	if len(txs) != len(wantHashes) {
		t.Fatalf("decoded %d transactions, want %d", len(txs), len(wantHashes))
	}
	for i, want := range wantHashes {
		if got := txs[i].Hash().String(); got != want {
			t.Fatalf("transaction %d hash: got %s, want %s", i, got, want)
		}
	}

	// Preprod epoch 313 nonce and active stake for the issuing pool.
	nonce, err := hex.DecodeString("e37b08f29f4facb85a31472c8a5b94ad733537dd44b7e48da6e70af18612f707")
	if err != nil {
		t.Fatal(err)
	}
	valid, _, err := VerifyNativeBlock(block, nonce, 129600, 62, PraosLeaderEligibilityParameters{
		StakeNumerator:        294_092_558_646_913,
		StakeDenominator:      1_568_977_530_838_797,
		ActiveSlotNumerator:   1,
		ActiveSlotDenominator: 20,
	})
	if err != nil || !valid {
		t.Fatalf("native verification rejected preprod block 5183974: valid=%v err=%v", valid, err)
	}
}

func TestAuthenticatedHostStateFixtureRejectsPhase2InvalidTarget(t *testing.T) {
	fixtureHex, err := os.ReadFile("testdata/babbage_host_state_tx_validity_block.hex")
	if err != nil {
		t.Fatalf("read HostState validity fixture: %v", err)
	}
	blockCbor, err := hex.DecodeString(strings.TrimSpace(string(fixtureHex)))
	if err != nil {
		t.Fatalf("decode HostState validity fixture: %v", err)
	}
	epochNonce := bytes.Repeat([]byte{0x55}, 32)
	block, err := DecodeLedgerBlock(blockCbor)
	if err != nil {
		t.Fatalf("decode HostState validity block: %v", err)
	}

	alwaysEligibleLeaderParameters := PraosLeaderEligibilityParameters{
		StakeNumerator:        1,
		StakeDenominator:      1,
		ActiveSlotNumerator:   1,
		ActiveSlotDenominator: 1,
	}
	valid, result, err := VerifyNativeBlock(block, epochNonce, 100, 62, alwaysEligibleLeaderParameters)
	if err != nil {
		t.Fatalf("verify HostState validity block: %v", err)
	}
	if !valid {
		t.Fatal("expected HostState validity block to pass native authentication")
	}
	if result.OperationalCertificateSequenceNumber != 0 {
		t.Fatalf("operational certificate sequence: got %d want 0", result.OperationalCertificateSequenceNumber)
	}
	header, err := nativeBabbageHeader(block)
	if err != nil {
		t.Fatalf("extract HostState fixture header: %v", err)
	}
	headerValid, _, err := VerifyNativeHeader(header, epochNonce, 100, 62, alwaysEligibleLeaderParameters)
	if err != nil {
		t.Fatalf("verify HostState fixture header: %v", err)
	}
	if !headerValid {
		t.Fatal("expected HostState fixture header to pass native authentication")
	}

	transactions := block.Transactions()
	if len(transactions) != 2 {
		t.Fatalf("transaction count: got %d want 2", len(transactions))
	}
	if transactions[0].IsValid() {
		t.Fatal("expected transaction zero to be phase-2 invalid")
	}
	if !transactions[1].IsValid() {
		t.Fatal("expected transaction one to be valid")
	}
	if got, want := transactions[0].Hash().String(), "3e9ffe7e260c65730f2b1f9795faa55d18b104f432781806b85f19bc299eca8b"; got != want {
		t.Fatalf("invalid transaction hash: got %s want %s", got, want)
	}
	if got, want := transactions[1].Hash().String(), "fa257a312429d9d354114f1a5932f137445acd48aac6045e66ffd3c4d6328207"; got != want {
		t.Fatalf("valid transaction hash: got %s want %s", got, want)
	}

	policyID := bytes.Repeat([]byte{0x24}, 28)
	tokenName := []byte("host-state")
	produced := transactions[0].Produced()
	if len(produced) != 1 {
		t.Fatalf("invalid transaction produced output count: got %d want 1 collateral return", len(produced))
	}
	collateralRoot, err := extractIbcStateRootFromOutputs(utxoOutputs(produced), 0, policyID, tokenName)
	if err != nil {
		t.Fatalf("extract collateral-return root: %v", err)
	}
	if want := bytes.Repeat([]byte{0x99}, 32); !bytes.Equal(collateralRoot, want) {
		t.Fatalf("collateral-return root: got %x want %x", collateralRoot, want)
	}
	if _, err := ExtractHostStateTxBodyCborFromBlock(block, transactions[0].Hash().String()); err == nil || !strings.Contains(err.Error(), "phase-2 invalid") {
		t.Fatalf("decoded block accepted invalid HostState transaction: %v", err)
	}
	if _, err := ExtractHostStateTxBodyCborFromAnchorBlock(blockCbor, transactions[0].Hash().String()); err == nil || !strings.Contains(err.Error(), "phase-2 invalid") {
		t.Fatalf("expected invalid transaction body rejection, got %v", err)
	}
	if _, err := ExtractIbcStateRootFromAnchorBlock(blockCbor, transactions[0].Hash().String(), 0, policyID, tokenName); err == nil || !strings.Contains(err.Error(), "phase-2 invalid") {
		t.Fatalf("expected invalid transaction root rejection, got %v", err)
	}
	if _, err := ExtractHostStateTxBodyCborFromAnchorBlock(blockCbor, transactions[1].Hash().String()); err != nil {
		t.Fatalf("extract valid transaction body: %v", err)
	}
	root, err := ExtractIbcStateRootFromAnchorBlock(blockCbor, transactions[1].Hash().String(), 0, policyID, tokenName)
	if err != nil {
		t.Fatalf("extract valid transaction root: %v", err)
	}
	if want := bytes.Repeat([]byte{0x43}, 32); !bytes.Equal(root, want) {
		t.Fatalf("valid transaction root: got %x want %x", root, want)
	}
}

func TestConwayHostStateTargetRespectsInvalidTransactionIndex(t *testing.T) {
	body := ledger.ConwayTransactionBody{TxDonation: 1}
	body.TxFee = 1
	encodeBlock := func(invalidTransactions []uint) []byte {
		blockCbor, err := cbor.Encode(&ledger.ConwayBlock{
			BlockHeader:            &ledger.ConwayBlockHeader{BabbageBlockHeader: *fixtureHeader()},
			TransactionBodies:      []ledger.ConwayTransactionBody{body},
			TransactionWitnessSets: []ledger.ConwayTransactionWitnessSet{{}},
			TransactionMetadataSet: common.TransactionMetadataSet{},
			InvalidTransactions:    invalidTransactions,
		})
		if err != nil {
			t.Fatalf("encode Conway block: %v", err)
		}
		return blockCbor
	}

	blockCbor := encodeBlock([]uint{})
	block, err := DecodeLedgerBlock(blockCbor)
	if err != nil {
		t.Fatalf("decode Conway block: %v", err)
	}
	if _, ok := block.(*rawConwayBlock); !ok {
		t.Fatalf("decoded Conway fixture as %T", block)
	}
	transactions := block.Transactions()
	if len(transactions) == 0 {
		t.Fatal("Conway fixture has no transactions")
	}
	targetHash := transactions[0].Hash()
	if _, err := ExtractHostStateTxBodyCborFromAnchorBlock(blockCbor, targetHash.String()); err != nil {
		t.Fatalf("extract valid Conway transaction body: %v", err)
	}

	invalidBlockCbor := encodeBlock([]uint{0})
	invalidBlock, err := DecodeLedgerBlock(invalidBlockCbor)
	if err != nil {
		t.Fatalf("decode Conway invalid-transaction fixture: %v", err)
	}
	if _, ok := invalidBlock.(*rawConwayBlock); !ok {
		t.Fatalf("decoded invalid Conway fixture as %T", invalidBlock)
	}
	if invalidBlock.Transactions()[0].IsValid() {
		t.Fatal("expected Conway transaction zero to be phase-2 invalid")
	}
	if _, err := ExtractHostStateTxBodyCborFromAnchorBlock(invalidBlockCbor, targetHash.String()); err == nil || !strings.Contains(err.Error(), "phase-2 invalid") {
		t.Fatalf("expected invalid Conway transaction rejection, got %v", err)
	}
}

func TestDecodeLedgerHeaderRequiresExactInput(t *testing.T) {
	original := fixtureHeader()
	original.Body.BlockNumber = 42
	original.Body.Slot = 84

	headerCbor, err := cbor.Encode(original)
	if err != nil {
		t.Fatalf("encode header: %v", err)
	}
	decoded, err := DecodeLedgerHeader(headerCbor)
	if err != nil {
		t.Fatalf("decode exact header: %v", err)
	}
	if decoded.BlockNumber() != original.BlockNumber() || decoded.SlotNumber() != original.SlotNumber() {
		t.Fatalf(
			"decoded header fields mismatch: got height=%d slot=%d want height=%d slot=%d",
			decoded.BlockNumber(),
			decoded.SlotNumber(),
			original.BlockNumber(),
			original.SlotNumber(),
		)
	}
	if !bytes.Equal(decoded.Cbor(), headerCbor) {
		t.Fatal("decoded header did not preserve the exact signed CBOR bytes")
	}

	withTrailingByte := append(bytes.Clone(headerCbor), 0x00)
	if _, err := DecodeLedgerHeader(withTrailingByte); err == nil {
		t.Fatal("expected trailing header bytes to be rejected")
	}

	if len(headerCbor) < 2 {
		t.Fatal("encoded test header is unexpectedly short")
	}
	if _, err := DecodeLedgerHeader(headerCbor[:len(headerCbor)-1]); err == nil {
		t.Fatal("expected truncated header CBOR to be rejected")
	}
}

func TestEncodeNativeVerifiedBlockBodyHexStripsTaggedMetadata(t *testing.T) {
	bodyCbor := []byte{0xa0}
	witnessCbor := []byte{0xa0}
	taggedMetadataCbor := []byte{0xd9, 0x01, 0x03, 0xa1, 0x00, 0x01}

	var metadata cbor.LazyValue
	if err := metadata.UnmarshalCBOR(taggedMetadataCbor); err != nil {
		t.Fatalf("metadata unmarshal: %v", err)
	}

	bodyHex, err := EncodeNativeVerifiedBlockBodyHex(
		1,
		func(int) []byte { return bodyCbor },
		func(int) []byte { return witnessCbor },
		map[uint]*cbor.LazyValue{0: &metadata},
	)
	if err != nil {
		t.Fatalf("EncodeNativeVerifiedBlockBodyHex: %v", err)
	}

	bodyBytes, err := hex.DecodeString(bodyHex)
	if err != nil {
		t.Fatalf("decode body hex: %v", err)
	}
	var txsRaw [][]string
	if _, err := cbor.Decode(bodyBytes, &txsRaw); err != nil {
		t.Fatalf("decode native body wrapper: %v", err)
	}
	if len(txsRaw) != 1 {
		t.Fatalf("expected 1 tx, got %d", len(txsRaw))
	}
	if got, want := txsRaw[0][2], "a10001"; got != want {
		t.Fatalf("metadata mismatch: got %s want %s", got, want)
	}
}

func TestVerifyRawBlockBodyUsesEncodedWitnessShape(t *testing.T) {
	fields := rawBlockBodyFields{
		transactionBodies:      []byte{0x81, 0xa0},
		transactionWitnessSets: []byte{0xa1, 0x00, 0xa0},
		transactionMetadataSet: []byte{0xa0},
		invalidTransactions:    []byte{0x80},
	}

	expectedHash := rawBodyHash(fields)
	isValid, err := verifyRawBlockBody(fields, hex.EncodeToString(expectedHash[:]))
	if err != nil {
		t.Fatalf("verifyRawBlockBody: %v", err)
	}
	if !isValid {
		t.Fatal("expected raw body fields to verify")
	}

	arrayWitnessFields := fields
	arrayWitnessFields.transactionWitnessSets = []byte{0x81, 0xa0}
	isValid, err = verifyRawBlockBody(arrayWitnessFields, hex.EncodeToString(expectedHash[:]))
	if err != nil {
		t.Fatalf("verifyRawBlockBody with array witnesses: %v", err)
	}
	if isValid {
		t.Fatal("expected changed witness field encoding to produce a different body hash")
	}
}

func TestDecodeBabbageWitnessSetsPreservesRawRedeemerMap(t *testing.T) {
	rawWitnessSets := []byte{0x81, 0xa1, 0x05, 0xa0}

	witnessSets, err := decodeBabbageWitnessSets(rawWitnessSets, 1)
	if err != nil {
		t.Fatalf("decodeBabbageWitnessSets: %v", err)
	}
	if got, want := hex.EncodeToString(witnessSets[0].Cbor()), "a105a0"; got != want {
		t.Fatalf("witness set cbor mismatch: got %s want %s", got, want)
	}
}

func rawBodyHash(fields rawBlockBodyFields) [32]byte {
	transactionBodiesHash := blake2b.Sum256(fields.transactionBodies)
	transactionWitnessSetsHash := blake2b.Sum256(fields.transactionWitnessSets)
	transactionMetadataSetHash := blake2b.Sum256(fields.transactionMetadataSet)
	invalidTransactionsHash := blake2b.Sum256(fields.invalidTransactions)

	serialized := make([]byte, 0, 32*4)
	serialized = append(serialized, transactionBodiesHash[:]...)
	serialized = append(serialized, transactionWitnessSetsHash[:]...)
	serialized = append(serialized, transactionMetadataSetHash[:]...)
	serialized = append(serialized, invalidTransactionsHash[:]...)
	return blake2b.Sum256(serialized)
}

func fullStakePraosParameters() PraosLeaderEligibilityParameters {
	return PraosLeaderEligibilityParameters{
		StakeNumerator:        1,
		StakeDenominator:      1,
		ActiveSlotNumerator:   1,
		ActiveSlotDenominator: 20,
	}
}

func signedOperationalCertificateHeader(
	t *testing.T,
	sequenceNumber uint32,
	startKesPeriod uint32,
	slot uint64,
) (*ledger.BabbageBlockHeader, ed25519.PrivateKey) {
	t.Helper()

	privateKey := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{0x42}, ed25519.SeedSize))
	publicKey := privateKey.Public().(ed25519.PublicKey)
	header := &ledger.BabbageBlockHeader{}
	copy(header.Body.IssuerVkey[:], publicKey)
	header.Body.Slot = slot
	header.Body.OpCert.HotVkey = bytes.Repeat([]byte{0x24}, ed25519.PublicKeySize)
	header.Body.OpCert.SequenceNumber = uint64(sequenceNumber)
	header.Body.OpCert.KesPeriod = uint64(startKesPeriod)
	header.Body.OpCert.Signature = ed25519.Sign(
		privateKey,
		operationalCertificateSignableBytes(
			header.Body.OpCert.HotVkey,
			uint64(sequenceNumber),
			uint64(startKesPeriod),
		),
	)
	return header, privateKey
}

func cloneOperationalCertificateHeader(header *ledger.BabbageBlockHeader) *ledger.BabbageBlockHeader {
	clone := *header
	clone.Body.OpCert.HotVkey = bytes.Clone(header.Body.OpCert.HotVkey)
	clone.Body.OpCert.Signature = bytes.Clone(header.Body.OpCert.Signature)
	return &clone
}
