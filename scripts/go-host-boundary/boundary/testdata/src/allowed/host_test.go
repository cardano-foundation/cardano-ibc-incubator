package allowed

import "github.com/cosmos/cosmos-sdk/baseapp"

func hostFixture() { app := new(baseapp.BaseApp); app.SetAnteHandler(nil) }
