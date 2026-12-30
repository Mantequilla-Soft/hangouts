package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAPI records what the box uploads, in order.
type fakeAPI struct {
	mu       sync.Mutex
	got      []string          // names, in the order the uploads arrived
	lists    map[string]string // last body of each playlist
	onUpload func(name string) int
}

func (a *fakeAPI) handler(w http.ResponseWriter, r *http.Request) {
	name := filepath.Base(r.URL.Path)
	body, _ := io.ReadAll(r.Body)
	code := http.StatusNoContent
	if a.onUpload != nil {
		code = a.onUpload(name)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if code == http.StatusNoContent {
		a.got = append(a.got, name)
		if strings.HasSuffix(name, ".m3u8") {
			a.lists[name] = string(body)
			// Every segment the playlist names must have arrived before it.
			for _, line := range strings.Split(string(body), "\n") {
				if strings.HasSuffix(line, ".ts") && !contains(a.got, line) {
					a.got = append(a.got, "MISSING:"+line)
				}
			}
		}
	}
	w.WriteHeader(code)
}

func contains(xs []string, x string) bool {
	for _, y := range xs {
		if y == x {
			return true
		}
	}
	return false
}

func playlistOf(segs ...string) string {
	var b strings.Builder
	b.WriteString("#EXTM3U\n#EXT-X-TARGETDURATION:2\n")
	for _, s := range segs {
		b.WriteString("#EXTINF:2.000000,\n" + s + "\n")
	}
	return b.String()
}

// write puts a file the way ffmpeg does (temp name, then rename), with a later mtime each time.
func write(t *testing.T, dir, name, body string) {
	t.Helper()
	tmp := filepath.Join(dir, name+".tmp")
	if err := os.WriteFile(tmp, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
		t.Fatal(err)
	}
	mt := time.Now().Add(time.Duration(len(body)) * time.Millisecond)
	_ = os.Chtimes(filepath.Join(dir, name), mt, mt)
}

func round(t *testing.T, srv *httptest.Server, dir string, st *state) bool {
	t.Helper()
	return uploadRound(context.Background(), srv.Client(), dir, srv.URL, "tok", st.done, st.tries, st.lists)
}

type state struct {
	done  map[string]bool
	tries map[string]int
	lists map[string]time.Time
}

func newState() *state {
	return &state{map[string]bool{}, map[string]int{}, map[string]time.Time{}}
}

func TestPlaylistNeverNamesASegmentTheAPIHasNotGot(t *testing.T) {
	dir := t.TempDir()
	api := &fakeAPI{lists: map[string]string{}}
	// ffmpeg writes the next segment and playlist while the box is still uploading the first.
	var once sync.Once
	api.onUpload = func(name string) int {
		if name == "aaaaaaaa_0_00001.ts" {
			once.Do(func() {
				write(t, dir, "aaaaaaaa_0_00002.ts", "seg2")
				write(t, dir, "v0.m3u8", playlistOf("aaaaaaaa_0_00001.ts", "aaaaaaaa_0_00002.ts"))
			})
		}
		return http.StatusNoContent
	}
	srv := httptest.NewServer(http.HandlerFunc(api.handler))
	defer srv.Close()
	write(t, dir, "aaaaaaaa_0_00001.ts", "seg1")
	write(t, dir, "v0.m3u8", playlistOf("aaaaaaaa_0_00001.ts"))
	st := newState()
	for i := 0; i < 3; i++ {
		if !round(t, srv, dir, st) {
			t.Fatal("stopped")
		}
	}
	for _, g := range api.got {
		if strings.HasPrefix(g, "MISSING:") {
			t.Fatalf("a playlist named a segment the API did not have: %v", api.got)
		}
	}
	if !strings.Contains(api.lists["v0.m3u8"], "aaaaaaaa_0_00002.ts") {
		t.Fatalf("the newest playlist never went up: %v", api.got)
	}
}

func TestAFailedSegmentHoldsThePlaylistsBack(t *testing.T) {
	dir := t.TempDir()
	api := &fakeAPI{lists: map[string]string{}}
	fails := 1
	api.onUpload = func(name string) int {
		if strings.HasSuffix(name, ".ts") && fails > 0 {
			fails--
			return http.StatusServiceUnavailable
		}
		return http.StatusNoContent
	}
	srv := httptest.NewServer(http.HandlerFunc(api.handler))
	defer srv.Close()
	write(t, dir, "aaaaaaaa_0_00001.ts", "seg1")
	write(t, dir, "v0.m3u8", playlistOf("aaaaaaaa_0_00001.ts"))
	st := newState()
	round(t, srv, dir, st)
	if len(api.got) != 0 {
		t.Fatalf("the playlist went up while its segment had not: %v", api.got)
	}
	round(t, srv, dir, st)
	if strings.Join(api.got, ",") != "aaaaaaaa_0_00001.ts,v0.m3u8" {
		t.Fatalf("want the segment then the playlist, got %v", api.got)
	}
	// Nothing changed: nothing more goes up.
	round(t, srv, dir, st)
	if len(api.got) != 2 {
		t.Fatalf("uploaded again: %v", api.got)
	}
}

func TestASegmentThatKeepsFailingIsGivenUp(t *testing.T) {
	dir := t.TempDir()
	api := &fakeAPI{lists: map[string]string{}}
	api.onUpload = func(name string) int {
		if strings.HasSuffix(name, ".ts") {
			return http.StatusTooManyRequests
		}
		return http.StatusNoContent
	}
	srv := httptest.NewServer(http.HandlerFunc(api.handler))
	defer srv.Close()
	write(t, dir, "aaaaaaaa_0_00001.ts", "seg1")
	write(t, dir, "v0.m3u8", playlistOf("aaaaaaaa_0_00001.ts"))
	st := newState()
	for i := 0; i < 3; i++ {
		round(t, srv, dir, st)
	}
	// After three tries the stream goes on without it.
	if !contains(api.got, "v0.m3u8") {
		t.Fatalf("the playlists stayed back: %v", api.got)
	}
}

func TestTheAPISayingNoStopsTheUploads(t *testing.T) {
	dir := t.TempDir()
	api := &fakeAPI{lists: map[string]string{}, onUpload: func(string) int { return http.StatusNotFound }}
	srv := httptest.NewServer(http.HandlerFunc(api.handler))
	defer srv.Close()
	write(t, dir, "aaaaaaaa_0_00001.ts", "seg1")
	if round(t, srv, dir, newState()) {
		t.Fatal("went on after a 404")
	}
}

func TestPacketsLostOnTheWayInAreCounted(t *testing.T) {
	c := lossCounter{logged: time.Now()} // logged just now: only count
	for _, seq := range []uint16{65533, 65534, 1, 0, 2, 5} {
		c.see("f", seq)
	}
	// 65535 and 0 went missing (0 came late, a late one is not a new gap), then 3 and 4.
	if c.lost != 4 {
		t.Fatalf("lost %d, want 4", c.lost)
	}
}
