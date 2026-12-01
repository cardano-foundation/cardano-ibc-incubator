package aliases

import "github.com/cosmos/cosmos-sdk/baseapp"

type Application = baseapp.BaseApp

func New() *baseapp.BaseApp { return new(baseapp.BaseApp) }
