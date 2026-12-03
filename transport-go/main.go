package main

import (
	"context"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
)

var allowedProductionHosts = map[string]struct{}{
	"daily-cloudcode-pa.googleapis.com":                 {},
	"cloudcode-pa.googleapis.com":                       {},
	"daily-cloudcode-pa.sandbox.googleapis.com":         {},
	"autopush-cloudcode-pa.sandbox.googleapis.com":      {},
	"preprod-daily-cloudcode-pa.sandbox.googleapis.com": {},
	"oauth2.googleapis.com":                             {},
	"www.googleapis.com":                                {},
	"generativelanguage.googleapis.com":                 {},
}

var hopByHopHeaders = map[string]struct{}{
	"connection":          {},
	"keep-alive":          {},
	"proxy-authenticate":  {},
	"proxy-authorization": {},
	"proxy-connection":    {},
	"te":                  {},
	"trailer":             {},
	"trailers":            {},
	"transfer-encoding":   {},
	"upgrade":             {},
}

type poolEntry struct {
	transport *http.Transport
	lastUsed  time.Time
}

type transportPool struct {
	mu            sync.Mutex
	entries       map[string]*poolEntry
	rootCAs       *x509.CertPool
	allowLoopback bool
	idleTTL       time.Duration
}

func newTransportPool(rootCAs *x509.CertPool, allowLoopback bool) *transportPool {
	return &transportPool{
		entries:       make(map[string]*poolEntry),
		rootCAs:       rootCAs,
		allowLoopback: allowLoopback,
		idleTTL:       15 * time.Minute,
	}
}

func (p *transportPool) get(transportKey string, proxyRaw string) (*http.Transport, error) {
	key := transportKey
	if key == "" {
		key = "default"
	}
	proxyNorm := strings.TrimSpace(proxyRaw)
	var proxyFunc func(*http.Request) (*url.URL, error)
	if proxyNorm != "" {
		parsed, err := url.Parse(proxyNorm)
		if err != nil || parsed.Host == "" {
			return nil, fmt.Errorf("invalid upstream proxy URL")
		}
		scheme := strings.ToLower(parsed.Scheme)
		if scheme != "http" && scheme != "https" && scheme != "socks5" && scheme != "socks5h" {
			return nil, fmt.Errorf("unsupported upstream proxy scheme: %s", scheme)
		}
		proxyFunc = http.ProxyURL(parsed)
	}

	cacheKey := key + "\x00" + proxyNorm
	now := time.Now()

	p.mu.Lock()
	defer p.mu.Unlock()
	if entry, ok := p.entries[cacheKey]; ok {
		entry.lastUsed = now
		return entry.transport, nil
	}

	var tlsCfg *tls.Config
	if p.rootCAs != nil {
		tlsCfg = &tls.Config{
			MinVersion: tls.VersionTLS12,
			RootCAs:    p.rootCAs,
		}
	} else {
		// Native Go 1.26 crypto/tls defaults (TLS 1.3 + X25519MLKEM768 + native cipher/extension order).
		tlsCfg = &tls.Config{
			MinVersion: tls.VersionTLS12,
		}
	}

	dialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	tr := &http.Transport{
		Proxy:                 proxyFunc,
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		TLSClientConfig:       tlsCfg,
		MaxIdleConns:          8,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DisableCompression:    true,
	}
	p.entries[cacheKey] = &poolEntry{transport: tr, lastUsed: now}
	return tr, nil
}

func (p *transportPool) reapIdle(now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, entry := range p.entries {
		if now.Sub(entry.lastUsed) > p.idleTTL {
			entry.transport.CloseIdleConnections()
			delete(p.entries, k)
		}
	}
}

func (p *transportPool) count() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.entries)
}

func (p *transportPool) closeAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, entry := range p.entries {
		entry.transport.CloseIdleConnections()
		delete(p.entries, k)
	}
}

func validateTargetHost(rawHost string, allowLoopback bool) (string, string, error) {
	host := strings.TrimSpace(rawHost)
	if host == "" {
		return "", "", errors.New("missing target host")
	}
	hostname := host
	port := "443"
	if strings.Contains(host, ":") {
		h, p, err := net.SplitHostPort(host)
		if err != nil {
			return "", "", errors.New("invalid target host")
		}
		hostname = h
		port = p
	}
	lower := strings.ToLower(hostname)
	if _, ok := allowedProductionHosts[lower]; ok && port == "443" {
		return lower, lower, nil
	}
	if allowLoopback && (lower == "127.0.0.1" || lower == "localhost" || lower == "::1") {
		return net.JoinHostPort(lower, port), net.JoinHostPort(lower, port), nil
	}
	return "", "", fmt.Errorf("target host not allowed: %s", rawHost)
}

func validateTargetMethod(raw string) (string, error) {
	m := strings.ToUpper(strings.TrimSpace(raw))
	switch m {
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodOptions:
		return m, nil
	default:
		return "", fmt.Errorf("unsupported method: %s", raw)
	}
}

func parseConnectionHopHeaders(h http.Header) map[string]struct{} {
	extra := make(map[string]struct{})
	for _, val := range h.Values("Connection") {
		for _, field := range strings.Split(val, ",") {
			trimmed := strings.ToLower(strings.TrimSpace(field))
			if trimmed != "" {
				extra[trimmed] = struct{}{}
			}
		}
	}
	return extra
}

func copyForwardHeaders(dst, src http.Header) {
	connHop := parseConnectionHopHeaders(src)
	hasUA := false
	for k, vals := range src {
		lower := strings.ToLower(k)
		if strings.HasPrefix(lower, "x-agp-") || lower == "host" {
			continue
		}
		if _, skip := hopByHopHeaders[lower]; skip {
			continue
		}
		if _, skip := connHop[lower]; skip {
			continue
		}
		if lower == "user-agent" {
			hasUA = true
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
	if !hasUA {
		// Suppress Go's default "Go-http-client/2.0" User-Agent when caller omitted one.
		dst["User-Agent"] = []string{}
	}
}

func copyResponseHeaders(dst, src http.Header, omitContentLength bool) {
	connHop := parseConnectionHopHeaders(src)
	for k, vals := range src {
		lower := strings.ToLower(k)
		if _, skip := hopByHopHeaders[lower]; skip {
			continue
		}
		if _, skip := connHop[lower]; skip {
			continue
		}
		if omitContentLength && lower == "content-length" {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func newHandler(token string, pool *transportPool, allowLoopback bool) http.Handler {
	tokenBytes := []byte(token)
	mux := http.NewServeMux()

	checkAuth := func(r *http.Request) bool {
		got := []byte(r.Header.Get("X-AGP-Transport-Token"))
		return len(got) == len(tokenBytes) && subtle.ConstantTimeCompare(got, tokenBytes) == 1
	}

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":          true,
			"goVersion":   runtime.Version(),
			"activePools": pool.count(),
		})
	})

	mux.HandleFunc("/forward", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		targetAuthority, headerHost, err := validateTargetHost(r.Header.Get("X-AGP-Target-Host"), allowLoopback)
		if err != nil {
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		targetMethod, err := validateTargetMethod(r.Header.Get("X-AGP-Target-Method"))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		targetPath := r.Header.Get("X-AGP-Target-Path")
		if targetPath == "" || !strings.HasPrefix(targetPath, "/") {
			http.Error(w, "invalid target path", http.StatusBadRequest)
			return
		}
		scheme := "https"
		if allowLoopback && strings.EqualFold(strings.TrimSpace(r.Header.Get("X-AGP-Target-Scheme")), "http") {
			scheme = "http"
		}

		transportKey := r.Header.Get("X-AGP-Transport-Key")
		proxyRaw := r.Header.Get("X-AGP-Upstream-Proxy")
		tr, err := pool.get(transportKey, proxyRaw)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		var bodyReader io.Reader
		if r.Body != nil && r.ContentLength != 0 {
			bodyReader = r.Body
		}

		targetURL := fmt.Sprintf("%s://%s%s", scheme, targetAuthority, targetPath)
		outReq, err := http.NewRequestWithContext(r.Context(), targetMethod, targetURL, bodyReader)
		if err != nil {
			http.Error(w, "failed to construct upstream request", http.StatusBadRequest)
			return
		}
		outReq.Host = headerHost
		if r.ContentLength >= 0 {
			outReq.ContentLength = r.ContentLength
		}
		copyForwardHeaders(outReq.Header, r.Header)

		resp, err := tr.RoundTrip(outReq)
		if err != nil {
			if errors.Is(r.Context().Err(), context.Canceled) {
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    http.StatusBadGateway,
					"message": "Go upstream transport failed: " + err.Error(),
				},
			})
			return
		}
		defer resp.Body.Close()

		contentType := strings.ToLower(resp.Header.Get("Content-Type"))
		mayHaveTrailers := strings.HasPrefix(contentType, "application/grpc") ||
			len(resp.Trailer) > 0 ||
			resp.ContentLength < 0

		copyResponseHeaders(w.Header(), resp.Header, mayHaveTrailers)
		w.WriteHeader(resp.StatusCode)

		flusher, canFlush := w.(http.Flusher)
		buf := make([]byte, 32*1024)
		for {
			n, readErr := resp.Body.Read(buf)
			if n > 0 {
				if _, writeErr := w.Write(buf[:n]); writeErr != nil {
					return
				}
				if canFlush {
					flusher.Flush()
				}
			}
			if readErr != nil {
				if readErr != io.EOF {
					return
				}
				break
			}
		}

		if len(resp.Trailer) > 0 {
			for k, vals := range resp.Trailer {
				for _, v := range vals {
					w.Header().Add(http.TrailerPrefix+k, v)
				}
			}
		}
	})

	return mux
}

func loadCustomRootCAs(caFile string) (*x509.CertPool, error) {
	if strings.TrimSpace(caFile) == "" {
		return nil, nil
	}
	pemBytes, err := os.ReadFile(caFile)
	if err != nil {
		return nil, err
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, errors.New("failed to append custom CA certificate")
	}
	return pool, nil
}

func main() {
	socketPath := flag.String("socket", "", "Unix domain socket path")
	flag.Parse()

	if strings.TrimSpace(*socketPath) == "" {
		log.Fatal("--socket is required")
	}
	token := strings.TrimSpace(os.Getenv("AGP_TRANSPORT_TOKEN"))
	if token == "" {
		log.Fatal("AGP_TRANSPORT_TOKEN is required")
	}

	allowLoopback := os.Getenv("AGP_TRANSPORT_TEST_ALLOW_LOOPBACK") == "1"
	var rootCAs *x509.CertPool
	if allowLoopback {
		var err error
		rootCAs, err = loadCustomRootCAs(os.Getenv("AGP_TRANSPORT_TEST_CA_FILE"))
		if err != nil {
			log.Fatalf("failed to load test CA: %v", err)
		}
	}

	_ = os.Remove(*socketPath)
	listener, err := net.Listen("unix", *socketPath)
	if err != nil {
		log.Fatalf("listen unix %s: %v", *socketPath, err)
	}
	if err := os.Chmod(*socketPath, 0o600); err != nil {
		_ = listener.Close()
		_ = os.Remove(*socketPath)
		log.Fatalf("chmod socket: %v", err)
	}

	pool := newTransportPool(rootCAs, allowLoopback)
	server := &http.Server{
		Handler:           newHandler(token, pool, allowLoopback),
		ReadHeaderTimeout: 30 * time.Second,
	}

	stopCh := make(chan struct{})
	var stopOnce sync.Once
	triggerStop := func() {
		stopOnce.Do(func() {
			close(stopCh)
		})
	}

	// Reaper for idle per-account transports.
	go func() {
		ticker := time.NewTicker(2 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case now := <-ticker.C:
				pool.reapIdle(now)
			}
		}
	}()

	// Exit cleanly if parent Node process closes stdin pipe.
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		triggerStop()
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		triggerStop()
	}()

	go func() {
		<-stopCh
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
		pool.closeAll()
		_ = os.Remove(*socketPath)
	}()

	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		_ = os.Remove(*socketPath)
		log.Fatalf("serve error: %v", err)
	}
	_ = os.Remove(*socketPath)
}
