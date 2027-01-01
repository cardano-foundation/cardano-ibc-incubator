package hybrid

import (
	"crypto/sha256"

	"github.com/InjectiveLabs/injective-core/injective-chain/crypto/ethsecp256k1"
	injtypes "github.com/InjectiveLabs/injective-core/injective-chain/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// Public deterministic key for this disposable chain only.
func key() *ethsecp256k1.PrivKey {
	b := sha256.Sum256([]byte("cardano-ibc/injective-release/local-test-operator"))
	return &ethsecp256k1.PrivKey{Key: b[:]}
}

func init() {
	injtypes.SetBech32Prefixes(sdk.GetConfig())
	injtypes.SetBip44CoinType(sdk.GetConfig())
}

func signer() sdk.AccAddress { return sdk.AccAddress(key().PubKey().Address()) }
