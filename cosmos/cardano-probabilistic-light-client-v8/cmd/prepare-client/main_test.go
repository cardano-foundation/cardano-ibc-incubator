package main

import (
	"bytes"
	"io"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestPreparationInputLimit(t *testing.T) {
	const checkpoint = `{"client_state":"AQ=="}`
	padding := bytes.Repeat([]byte(" "), maxPreparationInputBytes-len(checkpoint))
	var request preparation

	// Put the JSON value at the end so decoding must reach the final byte.
	exact := io.MultiReader(bytes.NewReader(padding), strings.NewReader(checkpoint))
	require.NoError(t, readPreparation(exact, &request))
	require.Equal(t, []byte{1}, request.Client)

	// Both an oversized JSON value and a small value followed by excess data
	// must fail even when the decoder can already return a complete object.
	for _, input := range []io.Reader{
		io.MultiReader(bytes.NewReader(padding), strings.NewReader(" "+checkpoint)),
		io.MultiReader(strings.NewReader(checkpoint), bytes.NewReader(padding), strings.NewReader(" ")),
	} {
		require.EqualError(t, readPreparation(input, &request), "checkpoint preparation input exceeds 67108864 bytes")
	}
	require.ErrorContains(t, readPreparation(strings.NewReader("{"), &request), "unexpected EOF")
}
