package main

import (
	"crypto/tls"
	"crypto/x509"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func newH2TestServer(t *testing.T, handler http.Handler) (*httptest.Server, *x509.CertPool) {
	t.Helper()
	srv := httptest.NewUnstartedServer(handler)
	srv.EnableHTTP2 = true
	srv.TLS = &tls.Config{
		NextProtos: []string{"h2", "http/1.1"},
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)

	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	return srv, pool
}

func TestForwardUsesHTTP2PerAccountIsolationAndTrailers(t *testing.T) {
	var mu sync.Mutex
	seenAddrs := map[string][]string{}
	seenProtos := []string{}
	seenHeaders := http.Header{}

	upstream, rootCAs := newH2TestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenProtos = append(seenProtos, r.Proto)
		auth := r.Header.Get("Authorization")
		seenAddrs[auth] = append(seenAddrs[auth], r.RemoteAddr)
		seenHeaders = r.Header.Clone()
		mu.Unlock()

		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Add("Trailer", "Grpc-Status")
		w.Header().Add("Trailer", "Grpc-Message")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("chunk-1"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		_, _ = w.Write([]byte("-chunk-2"))
		w.Header().Set("Grpc-Status", "8")
		w.Header().Set("Grpc-Message", "RESOURCE_EXHAUSTED")
	}))

	tp := newTransportPool(rootCAs, true)
	t.Cleanup(tp.closeAll)

	proxySrv := httptest.NewServer(newHandler("secret-token", tp, true))
	t.Cleanup(proxySrv.Close)

	upstreamHost := strings.TrimPrefix(upstream.URL, "https://")
	call := func(accountKey, auth string) (string, http.Header) {
		req, err := http.NewRequest(http.MethodPost, proxySrv.URL+"/forward", strings.NewReader(`{"hello":"world"}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-AGP-Transport-Token", "secret-token")
		req.Header.Set("X-AGP-Target-Host", upstreamHost)
		req.Header.Set("X-AGP-Target-Path", "/v1internal:streamGenerateContent?alt=sse")
		req.Header.Set("X-AGP-Target-Method", "POST")
		req.Header.Set("X-AGP-Transport-Key", accountKey)
		req.Header.Set("Authorization", auth)
		req.Header.Set("User-Agent", "antigravity/hub/2.37.0 (aidev_client; os_type=linux; arch=amd64)")

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("unexpected status %d: %s", resp.StatusCode, string(b))
		}
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return string(body), resp.Trailer
	}

	bodyA1, trailersA1 := call("account:a", "Bearer tok-a")
	_, _ = call("account:a", "Bearer tok-a")
	_, _ = call("account:b", "Bearer tok-b")

	if bodyA1 != "chunk-1-chunk-2" {
		t.Fatalf("unexpected body: %q", bodyA1)
	}
	if trailersA1.Get("Grpc-Status") != "8" || trailersA1.Get("Grpc-Message") != "RESOURCE_EXHAUSTED" {
		t.Fatalf("missing trailers: %#v", trailersA1)
	}

	mu.Lock()
	defer mu.Unlock()
	for _, proto := range seenProtos {
		if proto != "HTTP/2.0" {
			t.Fatalf("expected HTTP/2.0 upstream, got %q", proto)
		}
	}
	if len(seenAddrs["Bearer tok-a"]) != 2 || seenAddrs["Bearer tok-a"][0] != seenAddrs["Bearer tok-a"][1] {
		t.Fatalf("expected same account to reuse H2 connection, got %v", seenAddrs["Bearer tok-a"])
	}
	if seenAddrs["Bearer tok-a"][0] == seenAddrs["Bearer tok-b"][0] {
		t.Fatalf("expected distinct connections per account, both used %s", seenAddrs["Bearer tok-a"][0])
	}
	for k := range seenHeaders {
		if strings.HasPrefix(strings.ToLower(k), "x-agp-") {
			t.Fatalf("internal header leaked upstream: %s", k)
		}
	}
}

func TestAuthAndHostAllowlist(t *testing.T) {
	tp := newTransportPool(nil, false)
	proxySrv := httptest.NewServer(newHandler("good-token", tp, false))
	t.Cleanup(proxySrv.Close)

	req, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/forward", nil)
	req.Header.Set("X-AGP-Transport-Token", "wrong")
	req.Header.Set("X-AGP-Target-Host", "daily-cloudcode-pa.googleapis.com")
	req.Header.Set("X-AGP-Target-Path", "/v1internal:fetchUserInfo")
	req.Header.Set("X-AGP-Target-Method", "POST")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for bad token, got %d", resp.StatusCode)
	}

	req2, _ := http.NewRequest(http.MethodPost, proxySrv.URL+"/forward", nil)
	req2.Header.Set("X-AGP-Transport-Token", "good-token")
	req2.Header.Set("X-AGP-Target-Host", "evil.example.com")
	req2.Header.Set("X-AGP-Target-Path", "/v1internal:fetchUserInfo")
	req2.Header.Set("X-AGP-Target-Method", "POST")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed host, got %d", resp2.StatusCode)
	}
}
