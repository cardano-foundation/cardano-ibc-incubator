package main

import (
	"github.com/cardano-foundation/cardano-ibc-incubator/scripts/go-map-determinism/maprange"
	"golang.org/x/tools/go/analysis/singlechecker"
)

func main() { singlechecker.Main(maprange.Analyzer) }
