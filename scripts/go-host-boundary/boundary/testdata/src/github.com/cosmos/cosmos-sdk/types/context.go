package types

type Context struct{}
type AnteHandler func(Context) error
type AnteDecorator interface{ AnteHandle(Context) error }
