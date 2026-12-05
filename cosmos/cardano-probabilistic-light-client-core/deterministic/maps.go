// Package deterministic provides canonical traversal for consensus code.
package deterministic

import "sort"

// Key excludes floats and pointers, whose ordering is unsuitable for state keys.
type Key interface {
	~string | ~int | ~int8 | ~int16 | ~int32 | ~int64 |
		~uint | ~uint8 | ~uint16 | ~uint32 | ~uint64
}

// SortedKeys returns keys in ascending order before any caller performs work.
func SortedKeys[K Key, V any](values map[K]V) []K {
	keys := make([]K, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	return keys
}
