package contract

import "os" // want "dependency outside approved verification boundary"

var process = os.Getpid
