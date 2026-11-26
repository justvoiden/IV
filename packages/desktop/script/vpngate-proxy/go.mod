module ivy/vpngate-proxy

go 1.27.3

require (
	github.com/ooni/minivpn v0.0.7
	gvisor.dev/gvisor v0.0.0-20261125213440-a3b4d7eb2042
)

require (
	github.com/andybalholm/brotli v1.0.4 // indirect
	github.com/apex/log v1.9.0 // indirect
	github.com/google/btree v1.1.2 // indirect
	github.com/klauspost/compress v1.15.15 // indirect
	github.com/pkg/errors v0.9.1 // indirect
	github.com/refraction-networking/utls v1.3.1 // indirect
	golang.org/x/crypto v0.57.0 // indirect
	golang.org/x/exp v0.0.0-20250711185948-6ae5c78190dc // indirect
	golang.org/x/sys v0.48.0 // indirect
	golang.org/x/time v0.15.0 // indirect
)

replace github.com/ooni/minivpn => ./third_party/minivpn
