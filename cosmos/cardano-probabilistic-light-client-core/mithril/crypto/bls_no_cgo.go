//go:build mithril_blst && !cgo

package crypto

// Give hosts that explicitly request blst a build error naming the missing flag.
var _ = mithril_blst_requires_CGO_ENABLED_1
