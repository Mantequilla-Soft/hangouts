// relay-sender: the GPU relay box's sender (lib/gpuRelay.ts, transcode.sh).
//
// transcode.sh's ffmpeg encodes OBS's stream in two (or three) qualities and
// sends each as RTP to 127.0.0.1 (one port per quality, one for the sound).
// This program sends them on to the 3Speak API's WHIP relay endpoint as ONE
// WebRTC stream whose qualities are simulcast layers, so LiveKit can give each
// viewer the quality their connection carries. ffmpeg's own WHIP output sends
// one quality only, which is why this exists.
//
// It also uploads the HLS files ffmpeg writes (the same qualities, as
// playlists and 2 s segments) to the API, which serves them to viewers who
// watch over HLS and keeps the best one for rewind, clips and the replay, so
// the server does not encode those itself.
//
// Exits when the WebRTC connection fails or on SIGTERM/SIGINT (after ending
// the WHIP session); MediaMTX then restarts or stops transcode.sh.
package main

import (
	"bytes"
	"context"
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
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/rtp"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

// The layer names, best first: LiveKit's ingress takes the first one listed
// in the offer as the high quality, then medium, then low.
var rids = []string{"f", "h", "q"}

// What LiveKit's ingress registers (ingress pkg/whip newMediaEngine): offering
// exactly this makes the answer match. The fmtp is signalling only; the
// stream itself is High profile, which ingress and browsers take as today.
const h264Fmtp = "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f"

func main() {
	whipURL := flag.String("whip", "", "WHIP endpoint (the API's /whip/_relay/<rid>)")
	videoAddrs := flag.String("video", "", "RTP listen addresses of the video qualities, best first, comma separated")
	audioAddr := flag.String("audio", "", "RTP listen address of the sound (Opus)")
	hlsDir := flag.String("hls-dir", "", "directory ffmpeg writes the HLS files to (optional)")
	hlsURL := flag.String("hls-url", "", "where the HLS files are uploaded to (optional)")
	flag.Parse()
	log.SetFlags(log.LstdFlags | log.LUTC)
	token := os.Getenv("RELAY_NODE_TOKEN")
	if *whipURL == "" || *videoAddrs == "" || token == "" {
		log.Fatal("need -whip, -video and RELAY_NODE_TOKEN")
	}
	addrs := strings.Split(*videoAddrs, ",")
	if len(addrs) > len(rids) {
		log.Fatalf("at most %d video qualities", len(rids))
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	if *hlsDir != "" && *hlsURL != "" {
		go uploadHLS(ctx, *hlsDir, strings.TrimRight(*hlsURL, "/"), token)
	}
	if err := send(ctx, *whipURL, token, addrs, *audioAddr); err != nil {
		log.Printf("sender: %v", err)
		os.Exit(1)
	}
}

// ── WebRTC ───────────────────────────────────────────────────────────────────

type input struct {
	conn  *net.UDPConn
	track *webrtc.TrackLocalStaticRTP
	rid   string
}

func listen(addr string) (*net.UDPConn, error) {
	ua, err := net.ResolveUDPAddr("udp", addr)
	if err != nil {
		return nil, err
	}
	c, err := net.ListenUDP("udp", ua)
	if err != nil {
		return nil, err
	}
	_ = c.SetReadBuffer(4 << 20)
	return c, nil
}

func newAPI() (*webrtc.API, error) {
	m := &webrtc.MediaEngine{}
	fb := []webrtc.RTCPFeedback{{Type: "goog-remb"}, {Type: "ccm", Parameter: "fir"}, {Type: "nack"}, {Type: "nack", Parameter: "pli"}}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000, SDPFmtpLine: h264Fmtp, RTCPFeedback: fb},
		PayloadType:        102,
	}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, err
	}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1"},
		PayloadType:        111,
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}
	// mid + rid on every video packet: how the receiver tells the layers apart.
	if err := webrtc.ConfigureSimulcastExtensionHeaders(m); err != nil {
		return nil, err
	}
	ir := &interceptor.Registry{}
	// NACK: resend what the ingress missed, from the last few seconds of the
	// best quality. Sender reports: audio/video sync.
	resend, err := nack.NewResponderInterceptor(nack.ResponderSize(resendPackets))
	if err != nil {
		return nil, err
	}
	ir.Add(resend)
	if err := webrtc.ConfigureRTCPReports(ir); err != nil {
		return nil, err
	}
	return webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(ir)), nil
}

func send(ctx context.Context, whipURL, token string, videoAddrs []string, audioAddr string) error {
	api, err := newAPI()
	if err != nil {
		return err
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return err
	}
	defer pc.Close()

	var video []input
	for i, a := range videoAddrs {
		c, err := listen(a)
		if err != nil {
			return err
		}
		defer c.Close()
		var opts []func(*webrtc.TrackLocalStaticRTP)
		rid := ""
		if len(videoAddrs) > 1 {
			rid = rids[i]
			opts = append(opts, webrtc.WithRTPStreamID(rid))
		}
		t, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000, SDPFmtpLine: h264Fmtp}, "video", "relay", opts...)
		if err != nil {
			return err
		}
		video = append(video, input{conn: c, track: t, rid: rid})
	}
	vt, err := pc.AddTransceiverFromTrack(video[0].track, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly})
	if err != nil {
		return err
	}
	for _, v := range video[1:] {
		if err := vt.Sender().AddEncoding(v.track); err != nil {
			return err
		}
	}
	var audio *input
	if audioAddr != "" {
		c, err := listen(audioAddr)
		if err != nil {
			return err
		}
		defer c.Close()
		t, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "audio", "relay")
		if err != nil {
			return err
		}
		if _, err := pc.AddTransceiverFromTrack(t, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendonly}); err != nil {
			return err
		}
		audio = &input{conn: c, track: t}
	}

	failed := make(chan error, 1)
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		log.Printf("connection %s", s)
		if s == webrtc.PeerConnectionStateFailed || s == webrtc.PeerConnectionStateClosed {
			select {
			case failed <- fmt.Errorf("connection %s", s):
			default:
			}
		}
	})

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		return err
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		return err
	}
	select {
	case <-gathered:
	case <-time.After(5 * time.Second):
	case <-ctx.Done():
		return nil
	}
	answer, resource, err := postOffer(ctx, whipURL, token, pc.LocalDescription().SDP, len(video))
	if err != nil {
		return err
	}
	defer endSession(resource, token)
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}); err != nil {
		return err
	}

	// The negotiated ids of the mid and rid header extensions.
	var midID, ridID uint8
	for _, e := range vt.Sender().GetParameters().HeaderExtensions {
		switch e.URI {
		case sdp.SDESMidURI:
			midID = uint8(e.ID)
		case sdp.SDESRTPStreamIDURI:
			ridID = uint8(e.ID)
		}
	}
	mid := vt.Mid()
	log.Printf("sending %d video qualities (mid %q, ext %d/%d), audio %v", len(video), mid, midID, ridID, audio != nil)

	errs := make(chan error, len(video)+2)
	for _, v := range video {
		go func(v input) {
			errs <- forward(v, func(h *rtp.Header) {
				if midID != 0 && mid != "" {
					_ = h.SetExtension(midID, []byte(mid))
				}
				if ridID != 0 && v.rid != "" {
					_ = h.SetExtension(ridID, []byte(v.rid))
				}
			})
		}(v)
	}
	if audio != nil {
		go func() { errs <- forward(*audio, nil) }()
	}
	// Read the ingress's RTCP (NACKs, keyframe requests): the interceptors act
	// on it only while it is read. Keyframe requests are not passed on: ffmpeg
	// makes one every 2 s anyway.
	for _, tr := range pc.GetTransceivers() {
		s := tr.Sender()
		if s == nil {
			continue
		}
		if len(video) > 1 && tr == vt {
			for _, v := range video {
				go drainSimulcast(s, v.rid)
			}
			continue
		}
		go drain(s)
	}

	select {
	case <-ctx.Done():
		return nil
	case err := <-failed:
		return err
	case err := <-errs:
		return err
	}
}

// Packets kept for resending, per quality (a power of two): about 6 s of 1080p.
const resendPackets = 4096

// forward reads ffmpeg's RTP for one track and writes it into the track,
// which gives it the connection's ssrc and payload type.
func forward(in input, tag func(*rtp.Header)) error {
	buf := make([]byte, 1600)
	var lost lossCounter
	for {
		n, _, err := in.conn.ReadFromUDP(buf)
		if err != nil {
			return err
		}
		var p rtp.Packet
		if err := p.Unmarshal(buf[:n]); err != nil {
			continue
		}
		lost.see(in.rid, p.SequenceNumber)
		if tag != nil {
			tag(&p.Header)
		}
		if err := in.track.WriteRTP(&p); err != nil && !errors.Is(err, io.ErrClosedPipe) {
			return err
		}
	}
}

// lossCounter notices packets from ffmpeg that did not fit the socket's buffer
// (the kernel's limit holds some 180 of them; transcode.sh has ffmpeg spread
// big frames out for that reason). Such a packet was never sent, so the
// ingress can't get it by asking again: the box's log must say so.
type lossCounter struct {
	started bool
	last    uint16
	lost    int
	logged  time.Time
}

func (c *lossCounter) see(rid string, seq uint16) {
	gap := int16(seq - c.last)
	if c.started && gap > 1 {
		c.lost += int(gap) - 1
	}
	if !c.started || gap > 0 {
		c.started, c.last = true, seq
	}
	if c.lost > 0 && time.Since(c.logged) > 10*time.Second {
		log.Printf("quality %q: %d packets from ffmpeg were lost on the way in", rid, c.lost)
		c.lost, c.logged = 0, time.Now()
	}
}

func drain(s *webrtc.RTPSender) {
	buf := make([]byte, 1500)
	for {
		if _, _, err := s.Read(buf); err != nil {
			return
		}
	}
}

func drainSimulcast(s *webrtc.RTPSender, rid string) {
	buf := make([]byte, 1500)
	for {
		if _, _, err := s.ReadSimulcast(buf, rid); err != nil {
			return
		}
	}
}

func postOffer(ctx context.Context, whipURL, token, offer string, layers int) (answer, resource string, err error) {
	u, err := url.Parse(whipURL)
	if err != nil {
		return "", "", err
	}
	q := u.Query()
	q.Set("layers", fmt.Sprint(layers))
	u.RawQuery = q.Encode()
	rctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(rctx, http.MethodPost, u.String(), strings.NewReader(offer))
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Content-Type", "application/sdp")
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", "", err
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if res.StatusCode != http.StatusCreated && res.StatusCode != http.StatusOK {
		return "", "", fmt.Errorf("WHIP offer refused: %d %s", res.StatusCode, strings.TrimSpace(string(body)))
	}
	if loc := res.Header.Get("Location"); loc != "" {
		if l, err := u.Parse(loc); err == nil {
			resource = l.String()
		}
	}
	return string(body), resource, nil
}

func endSession(resource, token string) {
	if resource == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, resource, nil)
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if res, err := http.DefaultClient.Do(req); err == nil {
		res.Body.Close()
	}
}

// ── HLS upload ───────────────────────────────────────────────────────────────

// uploadHLS puts every new segment, then every changed playlist, to the API.
// ffmpeg writes each file under a temporary name and renames it when done
// (hls_flags temp_file), and writes a segment before the playlists that name
// it. So each round reads the changed playlists FIRST, then lists the
// segments: every segment a playlist names is in that list and goes up
// before the playlist does. (Read after the segment uploads, a playlist could
// name a segment ffmpeg wrote meanwhile, which the API would not have yet;
// over a long link that happens every few seconds.) A round whose segment
// uploads did not all go through sends no playlists: the next round tries
// again. The API answering 404 or 410 means it takes no files for this
// stream (a studio's OBS source): uploading stops, the stream itself goes on.
func uploadHLS(ctx context.Context, dir, base, token string) {
	client := &http.Client{Timeout: 15 * time.Second}
	done := map[string]bool{}       // segments uploaded (or given up on)
	tries := map[string]int{}       // failed uploads per segment
	lists := map[string]time.Time{} // playlists' mtime when last uploaded
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if !uploadRound(ctx, client, dir, base, token, done, tries, lists) {
			log.Printf("the API takes no HLS files for this stream, not uploading")
			return
		}
	}
}

// uploadRound is one round of uploadHLS. False when the API wants no more files.
func uploadRound(ctx context.Context, client *http.Client, dir, base, token string, done map[string]bool, tries map[string]int, lists map[string]time.Time) bool {
	type playlist struct {
		name string
		mod  time.Time
		body []byte
	}
	// 1. The playlists that changed, read now.
	var playlists []playlist
	entries, err := os.ReadDir(dir)
	if err != nil {
		return true
	}
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".m3u8") {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() || lists[name].Equal(info.ModTime()) {
			continue
		}
		body, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		playlists = append(playlists, playlist{name, info.ModTime(), body})
	}
	// 2. The segments, listed after: all that those playlists name are here.
	type file struct {
		name string
		mod  time.Time
	}
	var segs []file
	present := map[string]bool{}
	if entries, err = os.ReadDir(dir); err != nil {
		return true
	}
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".ts") {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		present[name] = true
		if !done[name] {
			segs = append(segs, file{name, info.ModTime()})
		}
	}
	for name := range done {
		if !present[name] {
			delete(done, name)
			delete(tries, name)
		}
	}
	sort.Slice(segs, func(i, j int) bool { return segs[i].mod.Before(segs[j].mod) })
	// 3. Segments in parallel (one per quality at a time is plenty).
	var wg sync.WaitGroup
	var mu sync.Mutex
	stopped := false
	pending := false
	sem := make(chan struct{}, 3)
	for _, s := range segs {
		wg.Add(1)
		sem <- struct{}{}
		go func(s file) {
			defer wg.Done()
			defer func() { <-sem }()
			body, err := os.ReadFile(filepath.Join(dir, s.name))
			code := 0
			if err == nil {
				code = put(ctx, client, base, token, s.name, "video/mp2t", body)
			}
			mu.Lock()
			defer mu.Unlock()
			switch {
			case code == http.StatusNotFound || code == http.StatusGone || code == http.StatusUnauthorized:
				stopped = true
			case code >= 200 && code < 300:
				done[s.name] = true
			case err != nil:
				done[s.name] = true // deleted by ffmpeg meanwhile
			default:
				tries[s.name]++
				if tries[s.name] >= 3 {
					done[s.name] = true
				} else {
					pending = true
				}
			}
		}(s)
	}
	wg.Wait()
	if stopped {
		return false
	}
	// 4. Then the playlists as read in step 1, unless a segment they may name is still to go.
	if pending {
		return true
	}
	for _, p := range playlists {
		code := put(ctx, client, base, token, p.name, "application/vnd.apple.mpegurl", p.body)
		if code == http.StatusNotFound || code == http.StatusGone || code == http.StatusUnauthorized {
			return false
		}
		if code >= 200 && code < 300 {
			lists[p.name] = p.mod
		}
	}
	return true
}

func put(ctx context.Context, client *http.Client, base, token, name, ctype string, body []byte) int {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, base+"/"+url.PathEscape(name), bytes.NewReader(body))
	if err != nil {
		return 0
	}
	req.Header.Set("Content-Type", ctype)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := client.Do(req)
	if err != nil {
		return 0
	}
	_, _ = io.Copy(io.Discard, res.Body)
	res.Body.Close()
	return res.StatusCode
}
