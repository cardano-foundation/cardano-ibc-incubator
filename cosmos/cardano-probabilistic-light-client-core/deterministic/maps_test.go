package deterministic

import (
	"reflect"
	"testing"
)

func TestSortedKeys(t *testing.T) {
	type key string
	for _, order := range [][]key{{"c", "a", "b"}, {"b", "c", "a"}, {"a", "b", "c"}} {
		values := map[key]int{}
		for i, k := range order {
			values[k] = i
		}
		if got := SortedKeys(values); !reflect.DeepEqual(got, []key{"a", "b", "c"}) {
			t.Fatalf("got %v", got)
		}
		if len(values) != 3 {
			t.Fatal("mutated source map")
		}
	}
	if got := SortedKeys(map[int]string{10: "ten", -1: "negative", 2: "two"}); !reflect.DeepEqual(got, []int{-1, 2, 10}) {
		t.Fatalf("numeric ordering: %v", got)
	}
	if got := SortedKeys(map[string]int(nil)); len(got) != 0 {
		t.Fatalf("nil map: %v", got)
	}
}
