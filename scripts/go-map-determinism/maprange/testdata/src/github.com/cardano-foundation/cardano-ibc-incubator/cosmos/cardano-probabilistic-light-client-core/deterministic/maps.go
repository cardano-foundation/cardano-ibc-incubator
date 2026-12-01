package deterministic

func SortedKeys(values map[string]int) []string {
	var keys []string
	for key := range values {
		keys = append(keys, key)
	}
	return keys
}

func otherHelper(values map[string]int) {
	for range values { // want "unordered map traversal"
		_ = values
	}
}
