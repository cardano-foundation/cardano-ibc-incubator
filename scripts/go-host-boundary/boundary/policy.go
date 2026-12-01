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
		ast.Inspect(file, func(node ast.Node) bool {
			switch n := node.(type) {
			case *ast.InterfaceType:
				typ := pass.TypesInfo.TypeOf(n)
				if typ == nil {
					return true
				}
				iface := typ.Underlying().(*types.Interface)
				if iface.NumMethods() == 0 {
					return true
				} // Data-only any and generic constraints.
				shape := interfaceShape(iface)
				if !slices.Contains(allowed.Interfaces, shape) {
					pass.Reportf(n.Pos(), "unapproved interface capability: %s", shape)
				}
			case *ast.Field:
				// Includes callback parameters, results, struct fields and interface methods.
				checkCallback(pass, n.Type, allowed)
			case *ast.TypeSpec:
				// Also covers named callback types and aliases, regardless of their names.
				checkCallback(pass, n.Type, allowed)
			}
			return true
		})
	}
	return nil, nil
}

func checkCallback(pass *analysis.Pass, expr ast.Expr, allowed capabilities) {
	typ := pass.TypesInfo.TypeOf(expr)
	if typ == nil {
		return
	}
	sig, ok := typ.Underlying().(*types.Signature)
	if !ok {
		return
	}
	shape := signatureShape(sig)
	if !slices.Contains(allowed.Callbacks, shape) {
		pass.Reportf(expr.Pos(), "unapproved callback capability: %s", shape)
	}
}
