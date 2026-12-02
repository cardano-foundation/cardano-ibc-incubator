package boundary

import (
	"testing"

	"golang.org/x/tools/go/analysis"
	"golang.org/x/tools/go/analysis/analysistest"
)

func TestHostBoundary(t *testing.T) {
	analysistest.Run(t, analysistest.TestData(), &analysis.Analyzer{Name: "hostboundary", Doc: "test forbidden APIs", Run: checkForbiddenAPIs}, "allowed", "forbidden")
}

func TestRejectsUnreviewedCapabilitiesWithoutKnownHostNames(t *testing.T) {
	policy := map[string]capabilities{
		"contract": {
			Imports:    []string{"cosmossdk.io/store/types"},
			Interfaces: []string{"Get([]byte)([]byte)", "Error()(string)"},
			Callbacks:  []string{"([]byte)([]byte)"},
		},
	}
	analyzer := &analysis.Analyzer{
		Name: "capabilities", Doc: "test positive capability boundary",
		Run: func(pass *analysis.Pass) (any, error) { return checkCapabilities(pass, policy) },
	}
	analysistest.Run(t, analysistest.TestData(), analyzer, "contract", "newpackage")
}
