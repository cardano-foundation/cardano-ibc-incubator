package unsafe

import mapping "maps"

type namedMap map[string]int

func check(values namedMap, slice []int) {
	for key := range values { // want "unordered map traversal"
		_ = values[key]
	}
	for _, value := range values { // want "unordered map traversal"
		_ = value
	}
	for range values { // want "unordered map traversal"
		_ = values
	}
	for _, value := range slice {
		_ = value
	}
	_ = values["lookup"]
	_ = mapping.Keys(values)          // want "unordered maps iterator"
	_ = mapping.Values(values)        // want "unordered maps iterator"
	_ = mapping.All(values)           // want "unordered maps iterator"
	keys := mapping.Keys[string, int] // want "unordered maps iterator"
	_ = keys
}

// A similarly named function is not an exemption.
func SortedKeys(values map[string]int) {
	for range values { // want "unordered map traversal"
		_ = values
	}
}

func generic[M ~map[string]int](values M) {
	for range values { // want "unordered map traversal"
		_ = values
	}
}
