package main

import (
	"github.com/cardano-foundation/cardano-ibc-incubator/scripts/go-host-boundary/boundary"
	"golang.org/x/tools/go/analysis/singlechecker"
)

func main() { singlechecker.Main(boundary.Analyzer) }
