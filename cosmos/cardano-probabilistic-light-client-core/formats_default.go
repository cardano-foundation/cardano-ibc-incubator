//go:build !cardano_dijkstra_rehearsal

package probabilisticcore

// Only the test binary for the hard fork rehearsal accepts Dijkstra.
const dijkstraRehearsal = false
