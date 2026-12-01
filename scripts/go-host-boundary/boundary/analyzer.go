// Package boundary keeps host application configuration out of light clients.
package boundary

import (
	"go/ast"
	"go/types"
	"strconv"
	"strings"

	"golang.org/x/tools/go/analysis"
)

const sdk = "github.com/cosmos/cosmos-sdk"

var Analyzer = &analysis.Analyzer{
	Name: "hostboundary",
	Doc:  "reject BaseApp access and host handler configuration in light-client modules",
	Run:  run,
}

func baseAppPackage(path string) bool {
	return path == sdk+"/baseapp" || strings.HasPrefix(path, sdk+"/baseapp/")
}

// These names describe host application configuration capabilities. Checking
// declarations as well as references also catches interfaces hiding BaseApp.
func hostCapability(name string) bool {
	switch name {
	case "AnteHandler", "SetAnteHandler", "SetPostHandler", "SetBeginBlocker",
		"SetEndBlocker", "SetPreBlocker", "SetInitChainer", "SetPrepareProposal",
		"SetProcessProposal", "SetExtendVoteHandler", "SetVerifyVoteExtensionHandler",
		"SetCheckTx", "SetStoreLoader", "MountStores", "MountKVStores",
		"MountTransientStores", "MountMemoryStores":
		return true
	}
	return false
}

func forbiddenType(typ types.Type) bool {
	typ = types.Unalias(typ)
	if ptr, ok := typ.(*types.Pointer); ok {
		return forbiddenType(ptr.Elem())
	}
	named, ok := typ.(*types.Named)
	if !ok || named.Obj().Pkg() == nil {
		return false
	}
	pkg := named.Obj().Pkg().Path()
	if baseAppPackage(pkg) {
		return true
	}
	if pkg == sdk+"/types" {
		switch named.Obj().Name() {
		case "AnteHandler", "AnteDecorator", "PostHandler":
			return true
		}
	}
	return false
}

func checkForbiddenAPIs(pass *analysis.Pass) (any, error) {
	for _, file := range pass.Files {
		if strings.HasSuffix(pass.Fset.Position(file.Pos()).Filename, "_test.go") {
			continue
		}
		// Generated production files are deliberately checked too.
		for _, spec := range file.Imports {
			path, err := strconv.Unquote(spec.Path.Value)
			if err == nil && baseAppPackage(path) {
				pass.Reportf(spec.Pos(), "light-client modules must not import BaseApp")
			}
		}
		ast.Inspect(file, func(node ast.Node) bool {
			id, ok := node.(*ast.Ident)
			if !ok {
				return true
			}
			obj := pass.TypesInfo.Uses[id]
			if obj == nil {
				obj = pass.TypesInfo.Defs[id]
			}
			if obj == nil {
				return true
			}
			_, function := obj.(*types.Func)
			field, variable := obj.(*types.Var)
			if hostCapability(obj.Name()) && (function || variable && field.IsField()) {
				pass.Reportf(id.Pos(), "host configuration capability %s is forbidden in light-client modules", obj.Name())
				return true
			}
			if function && obj.Pkg() != nil && baseAppPackage(obj.Pkg().Path()) {
				pass.Reportf(id.Pos(), "BaseApp methods and functions are forbidden in light-client modules")
				return true
			}
			if _, ok := obj.(*types.PkgName); ok {
				return true
			}
			if forbiddenType(obj.Type()) {
				pass.Reportf(id.Pos(), "BaseApp or transaction-handler type is forbidden in light-client modules")
			}
			return true
		})
	}
	return nil, nil
}
