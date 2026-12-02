package boundary

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/types"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/tools/go/analysis"
)

//go:embed policy.json
var policyJSON []byte

type capabilities struct {
	Imports    []string `json:"imports"`
	Interfaces []string `json:"interfaces"`
	Callbacks  []string `json:"callbacks"`
}

func run(pass *analysis.Pass) (any, error) {
	if _, err := checkForbiddenAPIs(pass); err != nil {
		return nil, err
	}
	var policy map[string]capabilities
	if err := json.Unmarshal(policyJSON, &policy); err != nil {
		return nil, fmt.Errorf("invalid host boundary policy: %w", err)
	}
	return checkCapabilities(pass, policy)
}

// Signatures omit argument names, so changing variable names cannot evade the
// policy. Fully qualified types preserve the actual capability being supplied.
func signatureShape(sig *types.Signature) string {
	tuple := func(values *types.Tuple) string {
		parts := make([]string, values.Len())
		for i := range parts {
			parts[i] = types.TypeString(values.At(i).Type(), nil)
		}
		return strings.Join(parts, ",")
	}
	suffix := ""
	if sig.Variadic() {
		suffix = " variadic"
	}
	return "(" + tuple(sig.Params()) + ")(" + tuple(sig.Results()) + ")" + suffix
}

func interfaceShape(iface *types.Interface) string {
	iface.Complete()
	methods := make([]string, iface.NumMethods())
	for i := range methods {
		method := iface.Method(i)
		methods[i] = method.Name() + signatureShape(method.Type().(*types.Signature))
	}
	slices.Sort(methods)
	return strings.Join(methods, "; ")
}

func checkCapabilities(pass *analysis.Pass, policy map[string]capabilities) (any, error) {
	allowed, known := policy[pass.Pkg.Path()]
	// go/packages can synthesize a test executable alongside an approved package.
	if pass.Pkg.Name() == "main" && strings.HasSuffix(pass.Pkg.Path(), ".test") {
		if _, approved := policy[strings.TrimSuffix(pass.Pkg.Path(), ".test")]; approved {
			return nil, nil
		}
	}
	for _, file := range pass.Files {
		if strings.HasSuffix(pass.Fset.Position(file.Pos()).Filename, "_test.go") {
			continue
		}
		if !known {
			pass.Reportf(file.Package, "unreviewed light-client package: declare its permitted dependencies and capabilities")
			continue
		}
		for _, spec := range file.Imports {
			path, err := strconv.Unquote(spec.Path.Value)
			if err == nil && !slices.Contains(allowed.Imports, path) {
				pass.Reportf(spec.Pos(), "dependency outside approved verification boundary: %s", path)
			}
		}
		seen := make(map[types.Type]bool)
		ast.Inspect(file, func(node ast.Node) bool {
			switch n := node.(type) {
			case *ast.InterfaceType:
				checkCapabilityType(pass, n, allowed, seen)
			case *ast.Field:
				checkCapabilityType(pass, n.Type, allowed, seen)
			case *ast.TypeSpec:
				checkCapabilityType(pass, n.Type, allowed, seen)
			}
			return true
		})
	}
	return nil, nil
}

// Follow resolved types so imported interfaces and containers cannot hide
// capabilities. A per-file visited set terminates cycles and avoids repeated diagnostics.
func checkCapabilityType(pass *analysis.Pass, expr ast.Expr, allowed capabilities, seen map[types.Type]bool) {
	var inspect func(types.Type)
	inspect = func(typ types.Type) {
		if typ == nil || seen[typ] {
			return
		}
		seen[typ] = true
		// Concrete dependency internals belong to the approved import boundary.
		// Local struct declarations are traversed through their literal AST type.
		if named, ok := types.Unalias(typ).(*types.Named); ok {
			if _, concrete := named.Underlying().(*types.Struct); concrete {
				return
			}
		}
		// The predeclared error interface carries failure data.
		if types.Identical(typ, types.Universe.Lookup("error").Type()) {
			return
		}
		switch t := typ.Underlying().(type) {
		case *types.Interface:
			t.Complete()
			if t.NumMethods() > 0 {
				shape := interfaceShape(t)
				if !slices.Contains(allowed.Interfaces, shape) {
					pass.Reportf(expr.Pos(), "unapproved interface capability: %s", shape)
				}
			}
		case *types.Signature:
			shape := signatureShape(t)
			if !slices.Contains(allowed.Callbacks, shape) {
				pass.Reportf(expr.Pos(), "unapproved callback capability: %s", shape)
			}
			inspect(t.Params())
			inspect(t.Results())
		case *types.Pointer:
			inspect(t.Elem())
		case *types.Slice:
			inspect(t.Elem())
		case *types.Array:
			inspect(t.Elem())
		case *types.Map:
			inspect(t.Key())
			inspect(t.Elem())
		case *types.Chan:
			inspect(t.Elem())
		case *types.Struct:
			for i := 0; i < t.NumFields(); i++ {
				inspect(t.Field(i).Type())
			}
		case *types.Tuple:
			for i := 0; i < t.Len(); i++ {
				inspect(t.At(i).Type())
			}
		}
	}
	inspect(pass.TypesInfo.TypeOf(expr))
}
