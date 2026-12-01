package boundary

import (
	"golang.org/x/tools/go/analysis/analysistest"
	"testing"
)

func TestHostBoundary(t *testing.T) {
	analysistest.Run(t, analysistest.TestData(), Analyzer, "allowed", "forbidden")
}
