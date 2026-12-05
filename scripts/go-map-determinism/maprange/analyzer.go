// Package maprange rejects unordered traversal in light-client production code.
package maprange

import (
	"go/ast"
	"go/types"
	"strings"

	"golang.org/x/tools/go/analysis"
)

const helperPackage = "github.com/cardano-foundation/cardano-ibc-incubator/cosmos/cardano-probabilistic-light-client-core/deterministic"

var Analyzer = &analysis.Analyzer{
	Name: "maprange",
	Doc:  "require sorted map traversal in light-client production code",
	Run:  run,
}

func run(pass *analysis.Pass) (any, error) {
	// This subtree is test support and is forbidden in production dependency graphs.
	support := strings.TrimSuffix(helperPackage, "deterministic") + "mithril/mithriltest"
	if pass.Pkg.Path() == support || strings.HasPrefix(pass.Pkg.Path(), support+"/") {
		return nil, nil
	}
	for _, file := range pass.Files {
		filename := pass.Fset.Position(file.Pos()).Filename
		if strings.HasSuffix(filename, "_test.go") || ast.IsGenerated(file) {
			continue
		}
		ast.Inspect(file, func(node ast.Node) bool {
			// Only the key-collection helper may traverse a map directly.
			if fn, ok := node.(*ast.FuncDecl); ok && pass.Pkg.Path() == helperPackage && fn.Name.Name == "SortedKeys" {
				return false
			}
			switch n := node.(type) {
			case *ast.RangeStmt:
				if typ := pass.TypesInfo.TypeOf(n.X); typ != nil {
					if containsMap(typ) {
						pass.Reportf(n.X.Pos(), "unordered map traversal: use deterministic.SortedKeys")
					}
				}
			case *ast.Ident:
				// Resolve objects rather than names so import aliases cannot bypass this.
				obj, ok := pass.TypesInfo.Uses[n].(*types.Func)
				if ok && obj.Pkg() != nil && obj.Pkg().Path() == "maps" {
					switch obj.Name() {
					case "Keys", "Values", "All":
						pass.Reportf(n.Pos(), "unordered maps iterator: use deterministic.SortedKeys")
					}
				}
			}
			return true
		})
	}
	return nil, nil
}

// A range expression can also have a type parameter constrained to maps.
func containsMap(typ types.Type) bool {
	switch t := typ.Underlying().(type) {
	case *types.Map:
		return true
	case *types.Interface:
		for i := 0; i < t.NumEmbeddeds(); i++ {
			if containsMap(t.EmbeddedType(i)) {
				return true
			}
		}
	case *types.Union:
		for i := 0; i < t.Len(); i++ {
			if containsMap(t.Term(i).Type()) {
				return true
			}
		}
	}
	return false
}
