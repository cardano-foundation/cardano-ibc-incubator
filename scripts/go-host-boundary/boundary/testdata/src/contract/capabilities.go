package contract

// Approved capability shapes do not depend on the interface's name.
type Reader interface{ Get([]byte) []byte }
type RenamedReader = Reader

func verify(store Reader) []byte { return store.Get(nil) }

// None of these names are on the forbidden API list.
type Controller interface { // want "unapproved interface capability"
	Configure(func(int) int) // want "unapproved callback capability" "unapproved callback capability"
}

func arbitrarySetup(control Controller) {}

type Indirect interface { // want "unapproved interface capability"
	Reader
	Controller
}

type Callbacks struct {
	Configure func(func(int) int) // want "unapproved callback capability" "unapproved callback capability"
}

type Hook func(int) int // want "unapproved callback capability"
type HookAlias = Hook   // want "unapproved callback capability"

func configureThroughArgument(setter func(func(int) int)) {} // want "unapproved callback capability" "unapproved callback capability"

func anonymous(control interface { // want "unapproved interface capability"
	Rewrite(func(int) int) // want "unapproved callback capability" "unapproved callback capability"
}) {
}
