package contract

import "os"

type fixtureController interface{ Configure(func(int) int) }

var fixtureProcess = os.Getpid
