// This probe deliberately does not link BLST, so it can inspect the emulated
// CPU even when the non-portable BLST constructor would fail before Go starts.
package main

import (
	"flag"
	"fmt"
	"os"
	"runtime"

	"golang.org/x/sys/cpu"
)

func main() {
	expectADX := flag.Bool("adx", false, "expected ADX support")
	expectBMI2 := flag.Bool("bmi2", false, "expected BMI2 support")
	flag.Parse()
	fmt.Printf("GOARCH=%s ADX=%t BMI2=%t\n", runtime.GOARCH, cpu.X86.HasADX, cpu.X86.HasBMI2)
	if runtime.GOARCH != "amd64" || cpu.X86.HasADX != *expectADX || cpu.X86.HasBMI2 != *expectBMI2 {
		os.Exit(1)
	}
}
