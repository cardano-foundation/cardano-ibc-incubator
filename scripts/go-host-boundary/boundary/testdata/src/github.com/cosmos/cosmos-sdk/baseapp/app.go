package baseapp

type BaseApp struct{}

func (*BaseApp) SetAnteHandler(any) {}

func (*BaseApp) ChainID() string { return "chain" }
