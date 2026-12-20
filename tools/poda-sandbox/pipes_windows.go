package main

// A pipe relay lets the program reach one service and nothing else. The helper opens a named pipe that only this run's
// AppContainer can open, and only from a process of its job, and copies each connection to a fixed target the program
// cannot reach itself: a pipe of the host, the pipe another sandboxed run serves, or one TCP address. The program
// still has no network and no loopback.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// PipeRelay is one pipe the program may open, \\.\pipe\<Name>, and where its connections go:
//
//	\\.\pipe\<name>            a pipe of the host
//	container:<SID>/<name>     the pipe \\.\pipe\LOCAL\<name> that the AppContainer <SID> serves
//	tcp:<host>:<port>          one TCP address, dialed by the helper
type PipeRelay struct {
	Name   string `json:"name"`
	Target string `json:"target"`
}

// PipeReport says what a relay let through.
type PipeReport struct {
	Name     string `json:"name"`
	Target   string `json:"target"`
	Accepted uint32 `json:"accepted"`
	Refused  uint32 `json:"refused"`
	Failed   uint32 `json:"failed"`
}

var (
	kernel32                        = windows.NewLazySystemDLL("kernel32.dll")
	procGetNamedPipeClientProcessId = kernel32.NewProc("GetNamedPipeClientProcessId")
	procGetNamedPipeServerProcessId = kernel32.NewProc("GetNamedPipeServerProcessId")
	procIsProcessInJob              = kernel32.NewProc("IsProcessInJob")
	pipeName                        = regexp.MustCompile(`^poda-[A-Za-z0-9-]{1,80}$`)
	hostName                        = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$`)
)

const (
	pipePrefix = `\\.\pipe\`
	// What the program may do with the pipe: read and write, which a client asks for as GENERIC_READ|GENERIC_WRITE,
	// without FILE_CREATE_PIPE_INSTANCE (0x4, inside FILE_GENERIC_WRITE): it can never serve the pipe in the helper's
	// place, nor use up its instances. A client asking for GENERIC_WRITE still connects.
	fileCreatePipeInstance = 0x4
	pipeClientAccess       = (windows.FILE_GENERIC_READ | windows.FILE_GENERIC_WRITE) &^ fileCreatePipeInstance
	pipeBuffer             = 64 << 10
	pipeInstances          = 16
	// Clients that fail in a row before the relay gives the pipe up: one gone early is normal, a run of them is not.
	maxConnectFailures = 64
	securitySqos       = 0x00100000
	securityIdentify   = 0x00010000
	tokenAppContainer  = 31
)

// target is where a relay sends its connections, parsed once.
type target struct {
	pipe string // a pipe path to dial
	sid  string // for a container target: the AppContainer that must serve it
	tcp  string // host:port
}

func parseTarget(raw string) (target, error) {
	switch {
	case strings.HasPrefix(raw, pipePrefix):
		if len(raw) <= len(pipePrefix) || strings.ContainsAny(raw[len(pipePrefix):], `/`) {
			return target{}, fmt.Errorf("pipe target %q is not a pipe of this machine", raw)
		}
		return target{pipe: raw}, nil
	case strings.HasPrefix(raw, "container:"):
		sid, name, ok := strings.Cut(strings.TrimPrefix(raw, "container:"), "/")
		if !ok || !pipeName.MatchString(name) {
			return target{}, fmt.Errorf("pipe target %q: container:<SID>/poda-<name>", raw)
		}
		parsed, err := windows.StringToSid(sid)
		if err != nil || !strings.HasPrefix(sid, "S-1-15-2-") {
			return target{}, fmt.Errorf("pipe target %q: %s is not an AppContainer SID", raw, sid)
		}
		var session uint32
		if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &session); err != nil {
			return target{}, err
		}
		path := fmt.Sprintf(`\\?\GLOBALROOT\Device\NamedPipe\Sessions\%d\AppContainerNamedObjects\%s\%s`, session, parsed.String(), name)
		return target{pipe: path, sid: parsed.String()}, nil
	case strings.HasPrefix(raw, "tcp:"):
		host, port, err := net.SplitHostPort(strings.TrimPrefix(raw, "tcp:"))
		number, portErr := strconv.Atoi(port)
		if err != nil || portErr != nil || number < 1 || number > 65535 || !hostName.MatchString(host) {
			return target{}, fmt.Errorf("pipe target %q: tcp:<host>:<port>", raw)
		}
		return target{tcp: net.JoinHostPort(host, port)}, nil
	}
	return target{}, fmt.Errorf("pipe target %q: a pipe, container:<SID>/<name> or tcp:<host>:<port>", raw)
}

func checkPipeRelay(spec PipeRelay) error {
	if !pipeName.MatchString(spec.Name) {
		return fmt.Errorf("pipe name %q: poda- and up to 80 letters, digits or dashes", spec.Name)
	}
	if strings.EqualFold(spec.Target, pipePrefix+spec.Name) {
		return fmt.Errorf("pipe %q is relayed to itself", spec.Name)
	}
	_, err := parseTarget(spec.Target)
	return err
}

type relay struct {
	spec     PipeRelay
	to       target
	job      windows.Handle
	sid      string
	sa       windows.SecurityAttributes
	accepted atomic.Uint32
	refused  atomic.Uint32
	failed   atomic.Uint32
	accept   windows.Overlapped
	mu       sync.Mutex
	closed   bool
	pending  windows.Handle
	handles  map[windows.Handle]bool
	ends     map[io.Closer]bool
	done     sync.WaitGroup
	// ctx ends with the relay: a dial still waiting gives up.
	ctx    context.Context
	cancel context.CancelFunc
}

// startRelay opens the pipe before the program starts: when it runs, the pipe is there, and nobody else serves it.
func startRelay(spec PipeRelay, user, app *windows.SID, job windows.Handle) (*relay, error) {
	to, err := parseTarget(spec.Target)
	if err != nil {
		return nil, err
	}
	// The user's own processes reach it as any pipe of theirs; the AppContainer's check also needs its own SID. The
	// low label lets the AppContainer, which runs at low integrity, write to it.
	sddl := fmt.Sprintf("D:P(A;;GA;;;%s)(A;;0x%x;;;%s)S:(ML;;NW;;;LW)", user, pipeClientAccess, app)
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, fmt.Errorf("pipe %s: %w", spec.Name, err)
	}
	r := &relay{spec: spec, to: to, job: job, sid: app.String(), handles: map[windows.Handle]bool{}, ends: map[io.Closer]bool{}}
	r.ctx, r.cancel = context.WithCancel(context.Background())
	// The descriptor is read by every instance the relay opens: it stays referenced as long as the relay.
	r.sa = windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(r.sa)), SecurityDescriptor: sd}
	if r.accept.HEvent, err = windows.CreateEvent(nil, 1, 0, nil); err != nil {
		return nil, err
	}
	first, err := r.instance(true)
	if err != nil {
		windows.CloseHandle(r.accept.HEvent)
		return nil, fmt.Errorf("pipe %s: %w", spec.Name, err)
	}
	r.pending = first
	r.done.Add(1)
	go r.serve()
	return r, nil
}

func (r *relay) instance(first bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(pipePrefix + r.spec.Name)
	if err != nil {
		return 0, err
	}
	flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	mode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS)
	return windows.CreateNamedPipe(name, flags, mode, pipeInstances, pipeBuffer, pipeBuffer, 0, &r.sa)
}

// track keeps a handle the relay must cancel when it stops; false when it has stopped.
func (r *relay) track(handle windows.Handle) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return false
	}
	r.handles[handle] = true
	return true
}

// release closes a tracked handle under the relay's lock, which stop also holds while it cancels: stop never cancels a
// handle value that was closed and given to something else.
func (r *relay) release(handle windows.Handle) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.handles, handle)
	_ = windows.CloseHandle(handle)
}

// connect submits the wait for a client under the relay's lock: stop cancels it, or it is never submitted.
func (r *relay) connect(listening windows.Handle) error {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return windows.ERROR_OPERATION_ABORTED
	}
	_ = windows.ResetEvent(r.accept.HEvent)
	err := windows.ConnectNamedPipe(listening, &r.accept)
	r.mu.Unlock()
	if errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		// The client came between the instance and the wait: it is connected.
		return nil
	}
	_, err = wait(listening, &r.accept, err)
	return err
}

func (r *relay) isClosed() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.closed
}

func wait(handle windows.Handle, op *windows.Overlapped, err error) (uint32, error) {
	if err != nil && !errors.Is(err, windows.ERROR_IO_PENDING) {
		return 0, err
	}
	var n uint32
	err = windows.GetOverlappedResult(handle, op, &n, true)
	return n, err
}

func (r *relay) serve() {
	defer r.done.Done()
	r.mu.Lock()
	listening := r.pending
	r.pending = 0
	r.mu.Unlock()
	// A refused or failed client leaves its instance waiting again, disconnected: the pipe's name never goes without
	// an instance, where a client would find nothing and another process could take the name.
	failures := 0
	for listening != 0 {
		if !r.track(listening) {
			_ = windows.CloseHandle(listening)
			return
		}
		if err := r.connect(listening); err != nil {
			if r.isClosed() {
				r.release(listening)
				return
			}
			// A client gone before it was accepted ends that connection, not the relay; one that keeps failing does.
			_ = windows.DisconnectNamedPipe(listening)
			if failures++; failures > maxConnectFailures {
				r.failed.Add(1)
				r.release(listening)
				return
			}
			continue
		}
		failures = 0
		if !r.fromRun(listening) {
			r.refused.Add(1)
			_ = windows.DisconnectNamedPipe(listening)
			continue
		}
		r.accepted.Add(1)
		// The next instance is made while this connection still holds the name. With every instance in use it waits for
		// a connection to end, so the relay of this one starts first: it must not be what the next one waits for.
		next, err := r.instance(false)
		r.done.Add(1)
		go r.relay(listening)
		switch {
		case err == nil:
			listening = next
		case errors.Is(err, windows.ERROR_PIPE_BUSY):
			listening = r.retryInstance()
		default:
			r.failed.Add(1)
			listening = 0
		}
	}
}

// retryInstance makes the next instance; all of them in use, it waits for one to end. Zero once the relay stopped, or
// when Windows refuses for another reason: the relay then serves no one else.
func (r *relay) retryInstance() windows.Handle {
	for !r.isClosed() {
		next, err := r.instance(false)
		if err == nil {
			return next
		}
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) {
			r.failed.Add(1)
			return 0
		}
		time.Sleep(50 * time.Millisecond)
	}
	return 0
}

// appContainerOf is the AppContainer SID of a process, or "" when it runs outside one.
func appContainerOf(process windows.Handle) string {
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return ""
	}
	defer token.Close()
	buf := make([]byte, 256)
	var size uint32
	if err := windows.GetTokenInformation(token, tokenAppContainer, &buf[0], uint32(len(buf)), &size); err != nil {
		return ""
	}
	sid := *(**windows.SID)(unsafe.Pointer(&buf[0]))
	if sid == nil {
		return ""
	}
	value := sid.String()
	// The SID lies inside buf.
	runtime.KeepAlive(buf)
	return value
}

func processOfPipe(handle windows.Handle, proc *windows.LazyProc) (windows.Handle, error) {
	var pid uint32
	if ok, _, err := proc.Call(uintptr(handle), uintptr(unsafe.Pointer(&pid))); ok == 0 {
		return 0, err
	}
	return windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
}

// fromRun is whether the client is a process of the run's job, in the run's own AppContainer.
func (r *relay) fromRun(client windows.Handle) bool {
	process, err := processOfPipe(client, procGetNamedPipeClientProcessId)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(process)
	var in int32
	if ok, _, _ := procIsProcessInJob.Call(uintptr(process), uintptr(r.job), uintptr(unsafe.Pointer(&in))); ok == 0 {
		return false
	}
	return in != 0 && appContainerOf(process) == r.sid
}

func dialPipe(path string, stopped func() bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	for attempt := 0; ; attempt++ {
		// Identification only: the other end can tell who called, never act as the helper.
		handle, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED|securitySqos|securityIdentify, 0)
		if err == nil {
			return handle, nil
		}
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) || attempt >= 100 || stopped() {
			return 0, err
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// dial opens the target; a container target must be served by that AppContainer, not by whoever made the name first.
func (r *relay) dial() (io.ReadWriteCloser, error) {
	if r.to.tcp != "" {
		dialer := net.Dialer{Timeout: 15 * time.Second}
		return dialer.DialContext(r.ctx, "tcp", r.to.tcp)
	}
	handle, err := dialPipe(r.to.pipe, r.isClosed)
	if err != nil {
		return nil, err
	}
	if r.to.sid != "" {
		server, err := processOfPipe(handle, procGetNamedPipeServerProcessId)
		served := err == nil && appContainerOf(server) == r.to.sid
		if err == nil {
			_ = windows.CloseHandle(server)
		}
		if !served {
			_ = windows.CloseHandle(handle)
			return nil, fmt.Errorf("%s is not served by %s", r.spec.Target, r.to.sid)
		}
	}
	end, err := newPipeEnd(handle)
	if err != nil {
		_ = windows.CloseHandle(handle)
	}
	return end, err
}

// pipeEnd reads and writes an overlapped pipe handle. It holds what the kernel uses while an operation is pending, on
// the heap, referenced by the relay until the connection ends.
type pipeEnd struct {
	handle windows.Handle
	read   windows.Overlapped
	write  windows.Overlapped
	// mu orders each submission with Close and free: an operation is submitted before Close cancels it, or not at
	// all, and nothing is cancelled once the handle is closed.
	mu     sync.Mutex
	closed bool
}

func newPipeEnd(handle windows.Handle) (*pipeEnd, error) {
	end := &pipeEnd{handle: handle}
	var err error
	if end.read.HEvent, err = windows.CreateEvent(nil, 1, 0, nil); err != nil {
		return nil, err
	}
	if end.write.HEvent, err = windows.CreateEvent(nil, 1, 0, nil); err != nil {
		windows.CloseHandle(end.read.HEvent)
		return nil, err
	}
	return end, nil
}

func (p *pipeEnd) Read(buf []byte) (int, error) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return 0, io.EOF
	}
	_ = windows.ResetEvent(p.read.HEvent)
	var n uint32
	err := windows.ReadFile(p.handle, buf, &n, &p.read)
	p.mu.Unlock()
	n, err = wait(p.handle, &p.read, err)
	if err == nil && n == 0 {
		err = io.EOF
	}
	return int(n), err
}

func (p *pipeEnd) Write(buf []byte) (int, error) {
	sent := 0
	for sent < len(buf) {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return sent, io.ErrClosedPipe
		}
		_ = windows.ResetEvent(p.write.HEvent)
		var n uint32
		err := windows.WriteFile(p.handle, buf[sent:], &n, &p.write)
		p.mu.Unlock()
		if n, err = wait(p.handle, &p.write, err); err != nil {
			return sent, err
		}
		if n == 0 {
			return sent, io.ErrShortWrite
		}
		sent += int(n)
	}
	return sent, nil
}

// Close cancels what is pending and refuses what comes after; the handle is closed by free, once no operation uses it.
func (p *pipeEnd) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		p.closed = true
		_ = windows.CancelIoEx(p.handle, nil)
	}
	return nil
}

func (p *pipeEnd) free() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	_ = windows.CloseHandle(p.handle)
	_ = windows.CloseHandle(p.read.HEvent)
	_ = windows.CloseHandle(p.write.HEvent)
}

func (r *relay) keep(end io.Closer) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return false
	}
	r.ends[end] = true
	return true
}

func (r *relay) drop(end io.Closer) {
	r.mu.Lock()
	delete(r.ends, end)
	r.mu.Unlock()
}

func (r *relay) relay(listening windows.Handle) {
	defer r.done.Done()
	// The accepted instance is now the client's end of this connection.
	r.mu.Lock()
	delete(r.handles, listening)
	r.mu.Unlock()
	client, err := newPipeEnd(listening)
	if err != nil {
		_ = windows.CloseHandle(listening)
		r.failed.Add(1)
		return
	}
	defer client.free()
	if !r.keep(client) {
		return
	}
	defer r.drop(client)
	server, err := r.dial()
	if err != nil {
		r.failed.Add(1)
		return
	}
	if !r.keep(server) {
		closeEnd(server)
		return
	}
	defer r.drop(server)
	stop := func() { _ = client.Close(); _ = server.Close() }
	var both sync.WaitGroup
	both.Add(2)
	go func() { defer both.Done(); copyEnd(server, client); stop() }()
	go func() { defer both.Done(); copyEnd(client, server); stop() }()
	both.Wait()
	closeEnd(server)
	// Closed, not disconnected: the program still reads what came last.
}

func closeEnd(end io.ReadWriteCloser) {
	_ = end.Close()
	if pipe, ok := end.(*pipeEnd); ok {
		pipe.free()
	}
}

func copyEnd(to io.Writer, from io.Reader) {
	buf := make([]byte, 32<<10)
	_, _ = io.CopyBuffer(struct{ io.Writer }{to}, struct{ io.Reader }{from}, buf)
}

// stop ends every connection and the pipe itself, and waits a moment for the copies to end.
func (r *relay) stop() PipeReport {
	r.cancel()
	r.mu.Lock()
	r.closed = true
	// Under the lock, which release holds too: these handles are still the relay's.
	for handle := range r.handles {
		_ = windows.CancelIoEx(handle, nil)
	}
	ends := make([]io.Closer, 0, len(r.ends))
	for end := range r.ends {
		ends = append(ends, end)
	}
	pending := r.pending
	r.pending = 0
	r.mu.Unlock()
	// A pipe end refuses a Close after free; a TCP connection closes once.
	for _, end := range ends {
		_ = end.Close()
	}
	if pending != 0 {
		_ = windows.CloseHandle(pending)
	}
	ended := make(chan struct{})
	go func() { r.done.Wait(); close(ended) }()
	select {
	case <-ended:
		_ = windows.CloseHandle(r.accept.HEvent)
	case <-time.After(2 * time.Second):
		// Something still waits on it: the event is left to the helper's exit.
	}
	return PipeReport{Name: r.spec.Name, Target: r.spec.Target, Accepted: r.accepted.Load(), Refused: r.refused.Load(), Failed: r.failed.Load()}
}

func currentUser() (*windows.SID, error) {
	token := windows.GetCurrentProcessToken()
	user, err := token.GetTokenUser()
	if err != nil {
		return nil, fmt.Errorf("the helper's user: %w", err)
	}
	return user.User.Sid.Copy()
}
