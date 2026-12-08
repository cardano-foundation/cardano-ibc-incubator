package forbidden

import (
	"aliases"
	app "github.com/cosmos/cosmos-sdk/baseapp" // want "must not import BaseApp"
	context "github.com/cosmos/cosmos-sdk/types"
)

type Hidden interface {
	SetAnteHandler(any)  // want "host configuration capability SetAnteHandler"
	AnteHandler() any    // want "host configuration capability AnteHandler"
	SetBeginBlocker(any) // want "host configuration capability SetBeginBlocker"
}

func configure(value Hidden) {
	value.SetAnteHandler(nil)      // want "host configuration capability SetAnteHandler"
	setter := value.SetAnteHandler // want "host configuration capability SetAnteHandler"
	setter(nil)
}

type Direct = app.BaseApp           // want "BaseApp or transaction-handler type" "BaseApp or transaction-handler type"
type Indirect = aliases.Application // want "BaseApp or transaction-handler type" "BaseApp or transaction-handler type"
type Handler = context.AnteHandler  // want "BaseApp or transaction-handler type" "BaseApp or transaction-handler type"

func indirectMethod() string {
	return aliases.New().ChainID() // want "BaseApp methods and functions are forbidden"
}

type Callbacks struct {
	SetAnteHandler func(any) // want "host configuration capability SetAnteHandler"
}
