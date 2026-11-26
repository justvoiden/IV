// vpngate-proxy: pure-Go userspace OpenVPN -> local HTTP/CONNECT proxy for VPNGate relays.
// Uses ooni/minivpn + gVisor netstack (zero TUN driver, zero admin privileges).
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/ooni/minivpn/pkg/config"
	"github.com/ooni/minivpn/pkg/tunnel"
	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/link/channel"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
)

type relay struct {
	HostName string
	IP       string
	Score    int64
	Country  string
	OVPN     []byte
	IsTCP    bool
}

type silentLogger struct{ verbose bool }

func (l silentLogger) Debug(s string) {
	if l.verbose {
		fmt.Fprintln(os.Stderr, "[debug]", s)
	}
}
func (l silentLogger) Debugf(f string, a ...interface{}) {
	if l.verbose {
		fmt.Fprintf(os.Stderr, "[debug] "+f+"\n", a...)
	}
}
func (l silentLogger) Info(s string) {
	if l.verbose {
		fmt.Fprintln(os.Stderr, "[info]", s)
	}
}
func (l silentLogger) Infof(f string, a ...interface{}) {
	if l.verbose {
		fmt.Fprintf(os.Stderr, "[info] "+f+"\n", a...)
	}
}
func (l silentLogger) Warn(s string) {
	if l.verbose {
		fmt.Fprintln(os.Stderr, "[warn]", s)
	}
}
func (l silentLogger) Warnf(f string, a ...interface{}) {
	if l.verbose {
		fmt.Fprintf(os.Stderr, "[warn] "+f+"\n", a...)
	}
}
func (l silentLogger) Error(s string) {
	if l.verbose {
		fmt.Fprintln(os.Stderr, "[error]", s)
	}
}
func (l silentLogger) Errorf(f string, a ...interface{}) {
	if l.verbose {
		fmt.Fprintf(os.Stderr, "[error] "+f+"\n", a...)
	}
}

func resolveViaDoH(ctx context.Context, host string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		"https://cloudflare-dns.com/dns-query?name="+host+"&type=A", nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/dns-json")
	client := &http.Client{Timeout: 8 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("doh status %d", resp.StatusCode)
	}
	var payload struct {
		Answer []struct {
			Type int    `json:"type"`
			Data string `json:"data"`
		} `json:"Answer"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return "", err
	}
	for _, a := range payload.Answer {
		if a.Type == 1 && net.ParseIP(a.Data) != nil {
			return a.Data, nil
		}
	}
	return "", errors.New("no A record in DoH response")
}

func fetchVPNGateRelays(ctx context.Context, country string) ([]relay, error) {
	resolvedIP, dohErr := resolveViaDoH(ctx, "www.vpngate.net")
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	transport := &http.Transport{
		TLSClientConfig: &tls.Config{ServerName: "www.vpngate.net"},
		DialContext: func(dctx context.Context, network, addr string) (net.Conn, error) {
			if dohErr == nil && resolvedIP != "" {
				_, port, err := net.SplitHostPort(addr)
				if err == nil {
					return dialer.DialContext(dctx, network, net.JoinHostPort(resolvedIP, port))
				}
			}
			return dialer.DialContext(dctx, network, addr)
		},
	}
	client := &http.Client{Transport: transport, Timeout: 20 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://www.vpngate.net/api/iphone/", nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("vpngate API status %d", resp.StatusCode)
	}

	var all []relay
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "*") || strings.HasPrefix(line, "#") {
			continue
		}
		fields, err := csv.NewReader(strings.NewReader(line)).Read()
		if err != nil || len(fields) < 15 {
			continue
		}
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(fields[14]))
		if err != nil || len(raw) == 0 {
			continue
		}
		score, _ := strconv.ParseInt(strings.TrimSpace(fields[2]), 10, 64)
		text := string(raw)
		isTCP := strings.Contains(text, "\nproto tcp") || strings.HasPrefix(text, "proto tcp")
		all = append(all, relay{
			HostName: strings.TrimSpace(fields[0]),
			IP:       strings.TrimSpace(fields[1]),
			Score:    score,
			Country:  strings.ToUpper(strings.TrimSpace(fields[6])),
			OVPN:     raw,
			IsTCP:    isTCP,
		})
	}
	if len(all) == 0 {
		return nil, errors.New("no relays parsed from vpngate feed")
	}

	sort.Slice(all, func(i, j int) bool {
		if all[i].IsTCP != all[j].IsTCP {
			return all[i].IsTCP
		}
		return all[i].Score > all[j].Score
	})

	if cc := strings.ToUpper(strings.TrimSpace(country)); cc != "" && cc != "AUTO" {
		var matched []relay
		for _, r := range all {
			if r.Country == cc {
				matched = append(matched, r)
			}
		}
		if len(matched) > 0 {
			return matched, nil
		}
	}
	return all, nil
}

type netstackBridge struct {
	stack  *stack.Stack
	ep     *channel.Endpoint
	tun    *tunnel.TUN
	nicID  tcpip.NICID
	cancel context.CancelFunc
	dnsMu  sync.Mutex
	dns    map[string]dnsEntry
}

type dnsEntry struct {
	ip      netip.Addr
	expires time.Time
}

func newNetstackBridge(tun *tunnel.TUN, verbose bool) (*netstackBridge, error) {
	ipStr := tun.LocalAddr().String()
	parsed, err := netip.ParseAddr(ipStr)
	if err != nil || !parsed.Is4() {
		return nil, fmt.Errorf("invalid tunnel local IPv4 %q: %w", ipStr, err)
	}
	if verbose {
		fmt.Fprintf(os.Stderr, "[netstack] local=%s remote=%s\n", ipStr, tun.RemoteAddr().String())
	}

	s := stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol},
	})
	ep := channel.New(512, 1420, "")
	const nicID tcpip.NICID = 1
	if err := s.CreateNIC(nicID, ep); err != nil {
		return nil, fmt.Errorf("create NIC: %v", err)
	}
	addrBytes := parsed.As4()
	protoAddr := tcpip.ProtocolAddress{
		Protocol:          ipv4.ProtocolNumber,
		AddressWithPrefix: tcpip.AddrFrom4(addrBytes).WithPrefix(),
	}
	if err := s.AddProtocolAddress(nicID, protoAddr, stack.AddressProperties{}); err != nil {
		return nil, fmt.Errorf("add address: %v", err)
	}
	s.SetRouteTable([]tcpip.Route{
		{Destination: header.IPv4EmptySubnet, NIC: nicID},
	})

	ctx, cancel := context.WithCancel(context.Background())
	b := &netstackBridge{
		stack:  s,
		ep:     ep,
		tun:    tun,
		nicID:  nicID,
		cancel: cancel,
		dns:    make(map[string]dnsEntry),
	}

	// Inbound: TUN -> gVisor
	go func() {
		buf := make([]byte, 2048)
		for {
			n, err := tun.Read(buf)
			if err != nil {
				if verbose {
					fmt.Fprintf(os.Stderr, "[tun<-err] %v\n", err)
				}
				return
			}
			if verbose {
				fmt.Fprintf(os.Stderr, "[tun<-] %d bytes v=%d\n", n, buf[0]>>4)
			}
			if n < 20 || (buf[0]>>4) != 4 {
				continue
			}
			pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{
				Payload: buffer.MakeWithData(buf[:n]),
			})
			ep.InjectInbound(ipv4.ProtocolNumber, pkt)
			pkt.DecRef()
		}
	}()

	// Outbound: gVisor -> TUN
	go func() {
		for {
			pkt := ep.ReadContext(ctx)
			if pkt == nil {
				return
			}
			view := pkt.ToView()
			cp := append([]byte(nil), view.AsSlice()...)
			view.Release()
			pkt.DecRef()
			if verbose {
				fmt.Fprintf(os.Stderr, "[->tun] %d bytes\n", len(cp))
			}
			if _, err := tun.Write(cp); err != nil && verbose {
				fmt.Fprintf(os.Stderr, "[->tun err] %v\n", err)
			}
		}
	}()

	return b, nil
}

func (b *netstackBridge) Close() {
	b.cancel()
	b.ep.Close()
	b.stack.Close()
	_ = b.tun.Close()
}

func (b *netstackBridge) resolveIPv4(ctx context.Context, host string) (netip.Addr, error) {
	if ip, err := netip.ParseAddr(host); err == nil && ip.Is4() {
		return ip, nil
	}
	key := strings.ToLower(strings.TrimSuffix(host, "."))
	b.dnsMu.Lock()
	if e, ok := b.dns[key]; ok && time.Now().Before(e.expires) {
		b.dnsMu.Unlock()
		return e.ip, nil
	}
	b.dnsMu.Unlock()

	for _, resolver := range [][4]byte{{1, 1, 1, 1}, {8, 8, 8, 8}} {
		ip, err := b.queryDNS(ctx, resolver, key)
		if err == nil {
			b.dnsMu.Lock()
			b.dns[key] = dnsEntry{ip: ip, expires: time.Now().Add(2 * time.Minute)}
			b.dnsMu.Unlock()
			return ip, nil
		}
	}
	return netip.Addr{}, fmt.Errorf("DNS lookup failed for %s", host)
}

func (b *netstackBridge) queryDNS(ctx context.Context, server [4]byte, host string) (netip.Addr, error) {
	raddr := &tcpip.FullAddress{
		NIC:  b.nicID,
		Addr: tcpip.AddrFrom4(server),
		Port: 53,
	}
	conn, err := gonet.DialUDP(b.stack, nil, raddr, ipv4.ProtocolNumber)
	if err != nil {
		return netip.Addr{}, err
	}
	defer conn.Close()
	deadline := time.Now().Add(5 * time.Second)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	_ = conn.SetDeadline(deadline)

	query := buildDNSQuery(host)
	if _, err := conn.Write(query); err != nil {
		return netip.Addr{}, err
	}
	resp := make([]byte, 512)
	n, err := conn.Read(resp)
	if err != nil {
		return netip.Addr{}, err
	}
	return parseDNSResponseA(resp[:n])
}

func buildDNSQuery(host string) []byte {
	// Standard DNS header: ID=0x4242, RD=1, QDCOUNT=1
	pkt := []byte{0x42, 0x42, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 {
			continue
		}
		pkt = append(pkt, byte(len(label)))
		pkt = append(pkt, []byte(label)...)
	}
	// Root label + QTYPE=A (1) + QCLASS=IN (1)
	pkt = append(pkt, 0x00, 0x00, 0x01, 0x00, 0x01)
	return pkt
}

func parseDNSResponseA(pkt []byte) (netip.Addr, error) {
	if len(pkt) < 12 {
		return netip.Addr{}, errors.New("short DNS packet")
	}
	ancount := int(pkt[6])<<8 | int(pkt[7])
	if ancount == 0 {
		return netip.Addr{}, errors.New("no DNS answers")
	}
	off := 12
	// Skip question section
	for off < len(pkt) && pkt[off] != 0 {
		if pkt[off]&0xc0 == 0xc0 {
			off += 2
			break
		}
		off += int(pkt[off]) + 1
	}
	if off < len(pkt) && pkt[off] == 0 {
		off++
	}
	off += 4 // QTYPE + QCLASS

	for i := 0; i < ancount && off+10 <= len(pkt); i++ {
		// Skip name
		if pkt[off]&0xc0 == 0xc0 {
			off += 2
		} else {
			for off < len(pkt) && pkt[off] != 0 {
				off += int(pkt[off]) + 1
			}
			off++
		}
		if off+10 > len(pkt) {
			break
		}
		rtype := int(pkt[off])<<8 | int(pkt[off+1])
		rdlen := int(pkt[off+8])<<8 | int(pkt[off+9])
		off += 10
		if off+rdlen > len(pkt) {
			break
		}
		if rtype == 1 && rdlen == 4 {
			return netip.AddrFrom4([4]byte{pkt[off], pkt[off+1], pkt[off+2], pkt[off+3]}), nil
		}
		off += rdlen
	}
	return netip.Addr{}, errors.New("no A record in DNS answer")
}

func (b *netstackBridge) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return nil, err
	}
	ip, err := b.resolveIPv4(ctx, host)
	if err != nil {
		return nil, err
	}
	full := tcpip.FullAddress{
		NIC:  b.nicID,
		Addr: tcpip.AddrFrom4(ip.As4()),
		Port: uint16(port),
	}
	return gonet.DialContextTCP(ctx, b.stack, full, ipv4.ProtocolNumber)
}

func startHTTPProxy(listenAddr string, dial func(context.Context, string, string) (net.Conn, error)) (*http.Server, net.Listener, error) {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return nil, nil, err
	}
	transport := &http.Transport{
		DialContext:           dial,
		ForceAttemptHTTP2:     false,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodConnect {
				handleConnect(w, r, dial)
				return
			}
			outReq := r.Clone(r.Context())
			outReq.RequestURI = ""
			outReq.Header.Del("Proxy-Connection")
			resp, err := transport.RoundTrip(outReq)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadGateway)
				return
			}
			defer resp.Body.Close()
			for k, vals := range resp.Header {
				for _, v := range vals {
					w.Header().Add(k, v)
				}
			}
			w.WriteHeader(resp.StatusCode)
			_, _ = io.Copy(w, resp.Body)
		}),
	}
	go func() {
		_ = srv.Serve(ln)
	}()
	return srv, ln, nil
}

func handleConnect(w http.ResponseWriter, r *http.Request, dial func(context.Context, string, string) (net.Conn, error)) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	upstream, err := dial(ctx, "tcp", r.Host)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = upstream.Close()
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, buf, err := hj.Hijack()
	if err != nil {
		_ = upstream.Close()
		return
	}
	_, _ = clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if buf.Reader.Buffered() > 0 {
			_, _ = io.CopyN(upstream, buf, int64(buf.Reader.Buffered()))
		}
		_, _ = io.Copy(upstream, clientConn)
		if tc, ok := upstream.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(clientConn, upstream)
		if tc, ok := clientConn.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
	}()
	wg.Wait()
	_ = upstream.Close()
	_ = clientConn.Close()
}

func connectRelay(ctx context.Context, ovpnBytes []byte, verbose bool) (*tunnel.TUN, error) {
	tmp, err := os.CreateTemp("", "ivy-vpngate-*.ovpn")
	if err != nil {
		return nil, err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := tmp.Write(ovpnBytes); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	_ = tmp.Close()

	ovpnOpts, err := config.ReadConfigFile(tmpPath)
	if err != nil {
		return nil, err
	}
	vpncfg := config.NewConfig(
		config.WithOpenVPNOptions(ovpnOpts),
		config.WithLogger(silentLogger{verbose: verbose}),
	)
	dialer := &net.Dialer{Timeout: 8 * time.Second}
	return tunnel.Start(ctx, dialer, vpncfg)
}

func main() {
	listenAddr := flag.String("listen", "127.0.0.1:0", "local HTTP proxy address")
	country := flag.String("country", "", "2-letter ISO country code filter")
	ovpnPath := flag.String("ovpn", "", "optional path to an .ovpn file (skips VPNGate feed)")
	verbose := flag.Bool("verbose", false, "enable verbose handshake logging")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var (
		tun      *tunnel.TUN
		selected relay
		lastErr  error
	)

	if *ovpnPath != "" {
		raw, err := os.ReadFile(*ovpnPath)
		if err != nil {
			fmt.Fprintf(os.Stderr, "read ovpn: %v\n", err)
			os.Exit(1)
		}
		tctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		tun, lastErr = connectRelay(tctx, raw, *verbose)
		cancel()
		selected = relay{IP: "custom", Country: ""}
	} else {
		fctx, fcancel := context.WithTimeout(ctx, 20*time.Second)
		relays, err := fetchVPNGateRelays(fctx, *country)
		fcancel()
		if err != nil {
			fmt.Fprintf(os.Stderr, "fetch relays: %v\n", err)
			os.Exit(1)
		}
		limit := len(relays)
		if limit > 12 {
			limit = 12
		}
		for _, r := range relays[:limit] {
			if ctx.Err() != nil {
				break
			}
			if *verbose {
				fmt.Fprintf(os.Stderr, "[try] %s (%s) tcp=%v score=%d\n", r.IP, r.Country, r.IsTCP, r.Score)
			}
			tctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			t, err := connectRelay(tctx, r.OVPN, *verbose)
			cancel()
			if err == nil {
				tun = t
				selected = r
				break
			}
			if *verbose {
				fmt.Fprintf(os.Stderr, "[fail] %s: %v\n", r.IP, err)
			}
			lastErr = err
		}
	}

	if tun == nil {
		fmt.Fprintf(os.Stderr, "vpngate connect failed: %v\n", lastErr)
		os.Exit(1)
	}

	bridge, err := newNetstackBridge(tun, *verbose)
	if err != nil {
		_ = tun.Close()
		fmt.Fprintf(os.Stderr, "netstack init: %v\n", err)
		os.Exit(1)
	}
	defer bridge.Close()

	srv, ln, err := startHTTPProxy(*listenAddr, bridge.DialContext)
	if err != nil {
		fmt.Fprintf(os.Stderr, "proxy listen: %v\n", err)
		os.Exit(1)
	}
	defer srv.Close()

	fmt.Printf("READY %s %s %s\n", ln.Addr().String(), selected.IP, selected.Country)
	<-ctx.Done()
}
