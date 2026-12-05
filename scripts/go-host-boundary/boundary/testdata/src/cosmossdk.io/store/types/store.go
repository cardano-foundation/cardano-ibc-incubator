package types

type CommitMultiStore interface {
	RollbackToVersion(int64) error
}

type Reader interface{ Get([]byte) []byte }
type ReaderAlias = Reader
type Hook func(int) int
