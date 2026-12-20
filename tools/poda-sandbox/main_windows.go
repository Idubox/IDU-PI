// poda-sandbox runs one program isolated by Windows itself, in place of a Docker container.
//
// The program runs in an AppContainer with no capability: it has no network, not even the host's loopback, and it
// can open only what Windows lets every app package open (the system, Program Files) plus the folders it is given.
// It runs inside a Job Object: memory, CPU and process limits, no clipboard or desktop, and every process it starts
// dies with the job. The folders are granted for the run and taken back after it, and the AppContainer is deleted.
//
//	poda-sandbox run <spec.json>      runs the spec; exits with the program's code
//	poda-sandbox cleanup <report.json> takes back what a run that was killed left granted
//
// The spec and the report are JSON files written and read by PODA. The program's standard input, output and error are
// the helper's own: nothing else is inherited.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Spec is what PODA asks for.
type Spec struct {
	// Name of the AppContainer: one per run, so that two runs never share what they were granted.
	Name       string            `json:"name"`
	Command    string            `json:"command"`
	Args       []string          `json:"args"`
	Cwd        string            `json:"cwd"`
	Env        map[string]string `json:"env"`
	ReadDirs   []string          `json:"readDirs"`
	WriteDirs  []string          `json:"writeDirs"`
	MemoryMB   uint64            `json:"memoryMB"`
	CPUPercent uint32            `json:"cpuPercent"`
	MaxProcs   uint32            `json:"maxProcesses"`
	Report     string            `json:"report"`
	// Pipes the program may open, each relayed to a pipe of the host; nothing else of the host is reachable.
	Pipes []PipeRelay `json:"pipes"`
}

// Grant is one folder given to the run.
type Grant struct {
	Path  string `json:"path"`
	Write bool   `json:"write"`
}

// Report is what the run did, written before the program starts and again when it ends, so that a helper killed
// halfway still says what to take back.
type Report struct {
	Name              string       `json:"name"`
	Sid               string       `json:"sid"`
	Granted           []Grant      `json:"granted"`
	Pid               uint32       `json:"pid,omitempty"`
	AppContainer      bool         `json:"appContainer"`
	ExitCode          *uint32      `json:"exitCode,omitempty"`
	LeftOver          *uint32      `json:"processesLeftWhenItEnded,omitempty"`
	ActiveAfterKill   *uint32      `json:"processesAfterTheJobEnded,omitempty"`
	ProfileDeleted    bool         `json:"profileDeleted"`
	GrantsTakenBack   bool         `json:"grantsTakenBack"`
	Error             string       `json:"error,omitempty"`
	FinishedAtUnixSec int64        `json:"finishedAt,omitempty"`
	Pipes             []PipeReport `json:"pipes,omitempty"`
}

var (
	userenv                          = windows.NewLazySystemDLL("userenv.dll")
	procCreateAppContainerProfile    = userenv.NewProc("CreateAppContainerProfile")
	procDeleteAppContainerProfile    = userenv.NewProc("DeleteAppContainerProfile")
	procDeriveAppContainerSidFromAcn = userenv.NewProc("DeriveAppContainerSidFromAppContainerName")
)

const (
	procThreadAttributeSecurityCapabilities = 0x00020009
	// PROC_THREAD_ATTRIBUTE_JOB_LIST (Windows 10): the process is created inside the job, never outside it for a moment.
	procThreadAttributeJobList = 0x0002000D
	jobCPURateEnable                        = 0x1
	jobCPURateHardCap                       = 0x4
	hresultAlreadyExists                    = 0x800700B7
	tokenIsAppContainer                     = 29
	readAccess                              = windows.GENERIC_READ | windows.GENERIC_EXECUTE
	writeAccess                             = windows.GENERIC_READ | windows.GENERIC_WRITE | windows.GENERIC_EXECUTE | windows.DELETE
)

type securityCapabilities struct {
	AppContainerSid *windows.SID
	Capabilities    uintptr
	CapabilityCount uint32
	Reserved        uint32
}

// jobAccounting is JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, which x/sys does not define.
type jobAccounting struct {
	TotalUserTime             int64
	TotalKernelTime           int64
	ThisPeriodTotalUserTime   int64
	ThisPeriodTotalKernelTime int64
	TotalPageFaultCount       uint32
	TotalProcesses            uint32
	ActiveProcesses           uint32
	TotalTerminatedProcesses  uint32
}

type cpuRateControl struct {
	ControlFlags uint32
	CPURate      uint32
}

func main() {
	if len(os.Args) != 3 {
		fail("usage: poda-sandbox run <spec.json> | cleanup <report.json>")
	}
	switch os.Args[1] {
	case "run":
		os.Exit(run(os.Args[2]))
	case "cleanup":
		var report Report
		if err := readJSON(os.Args[2], &report); err != nil {
			fail(err.Error())
		}
		// A run whose helper is alive holds its lock: what it granted is still in use.
		lock, err := lockRun(os.Args[2])
		if err != nil {
			fmt.Fprintln(os.Stderr, "poda-sandbox: the run is still active")
			os.Exit(3)
		}
		takeBack(&report)
		_ = writeJSON(os.Args[2], &report)
		_ = windows.CloseHandle(lock)
		if !report.GrantsTakenBack || !report.ProfileDeleted {
			os.Exit(1)
		}
	default:
		fail("unknown command " + os.Args[1])
	}
}

func fail(message string) {
	fmt.Fprintln(os.Stderr, "poda-sandbox: "+message)
	os.Exit(125)
}

func readJSON(path string, into any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, into)
}

// writeJSON replaces the file whole: a reader never sees half a report. Windows refuses to replace a file someone has
// open, and PODA reads the report while the run starts, waiting for its pid: the replacement is tried again until that
// read is over, so the report is never left behind (a caller waiting for the pid would wait for ever).
func writeJSON(path string, value any) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	for attempt := 0; ; attempt++ {
		err = os.Rename(tmp, path)
		if err == nil || attempt == 400 || !errors.Is(err, windows.ERROR_ACCESS_DENIED) && !errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
			return err
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func appContainerSid(name string) (*windows.SID, error) {
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	var sid *windows.SID
	hr, _, _ := procCreateAppContainerProfile.Call(uintptr(unsafe.Pointer(namePtr)), uintptr(unsafe.Pointer(namePtr)), uintptr(unsafe.Pointer(namePtr)), 0, 0, uintptr(unsafe.Pointer(&sid)))
	if uint32(hr) == hresultAlreadyExists {
		hr, _, _ = procDeriveAppContainerSidFromAcn.Call(uintptr(unsafe.Pointer(namePtr)), uintptr(unsafe.Pointer(&sid)))
	}
	if hr != 0 {
		return nil, fmt.Errorf("AppContainer %s: HRESULT 0x%08X", name, uint32(hr))
	}
	// The SID was allocated by Windows: a copy in Go memory outlives it.
	copied, err := sid.Copy()
	windows.FreeSid(sid)
	return copied, err
}

func deleteProfile(name string) bool {
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return false
	}
	hr, _, _ := procDeleteAppContainerProfile.Call(uintptr(unsafe.Pointer(namePtr)))
	// Already gone counts as deleted.
	return hr == 0 || uint32(hr) == 0x80070002
}

// lockRun holds a file beside the report, shared with no one, while a helper works on the run. Windows lets it go and
// deletes it when the helper ends however it ends, so a lock that cannot be taken means a helper is still at work.
func lockRun(reportPath string) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(reportPath + ".lock")
	if err != nil {
		return 0, err
	}
	return windows.CreateFile(name, windows.GENERIC_WRITE, 0, nil, windows.OPEN_ALWAYS, windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_DELETE_ON_CLOSE, 0)
}

// maxGrantedEntries bounds the folders a run may be given: each entry's permissions are rewritten twice.
const maxGrantedEntries = 200_000

// within says whether path is dir or inside it.
func within(path, dir string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// checkGrant refuses a folder whose permissions the run must not rewrite: a drive, the user's home or a folder that
// holds it, a folder that holds the run's own files, or a tree with a link or junction in it, whose target Windows
// would grant too.
func checkGrant(dir string, own []string) error {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir {
		return fmt.Errorf("%s: a folder to grant must be an absolute, clean path", dir)
	}
	if filepath.Dir(dir) == dir {
		return fmt.Errorf("%s: a whole drive is never granted", dir)
	}
	if home, err := os.UserHomeDir(); err == nil && within(home, dir) {
		return fmt.Errorf("%s: holds the user's home", dir)
	}
	for _, path := range own {
		if within(path, dir) {
			return fmt.Errorf("%s: holds the run's own %s", dir, path)
		}
	}
	entries := 0
	return filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		entries++
		if entries > maxGrantedEntries {
			return fmt.Errorf("%s: more than %d entries", dir, maxGrantedEntries)
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if data, ok := info.Sys().(*syscall.Win32FileAttributeData); !ok || data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return fmt.Errorf("%s: is a link or junction; it is never granted", path)
		}
		return nil
	})
}

// aclMutex is held, by every run of this user's session, while one reads a folder's DACL and writes it back: runs
// share folders (Node, Pi's package), and two changes made at once would each write back a list without the other's.
const aclMutex = `Local\poda-sandbox-acl`

// lockACLs waits for aclMutex and returns its release. A mutex belongs to the thread that holds it: the caller's
// goroutine stays on its thread until the release.
func lockACLs() (func(), error) {
	name, err := windows.UTF16PtrFromString(aclMutex)
	if err != nil {
		return nil, err
	}
	runtime.LockOSThread()
	handle, err := windows.CreateMutex(nil, false, name)
	if handle == 0 {
		runtime.UnlockOSThread()
		return nil, fmt.Errorf("%s: %w", aclMutex, err)
	}
	// WAIT_ABANDONED: a run that held it ended without releasing it; it is ours now all the same.
	if event, err := windows.WaitForSingleObject(handle, windows.INFINITE); err != nil || (event != windows.WAIT_OBJECT_0 && event != windows.WAIT_ABANDONED) {
		windows.CloseHandle(handle)
		runtime.UnlockOSThread()
		return nil, fmt.Errorf("%s: wait %d: %v", aclMutex, event, err)
	}
	return func() {
		windows.ReleaseMutex(handle)
		windows.CloseHandle(handle)
		runtime.UnlockOSThread()
	}, nil
}

// setAccess grants or takes back the AppContainer's access to a folder and what it holds.
func setAccess(path string, sid *windows.SID, mode windows.ACCESS_MODE, mask windows.ACCESS_MASK) error {
	unlock, err := lockACLs()
	if err != nil {
		return err
	}
	defer unlock()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	entry := windows.EXPLICIT_ACCESS{
		AccessPermissions: mask,
		AccessMode:        mode,
		Inheritance:       windows.SUB_CONTAINERS_AND_OBJECTS_INHERIT,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_WELL_KNOWN_GROUP,
			TrusteeValue: windows.TrusteeValueFromSID(sid),
		},
	}
	acl, err := windows.ACLFromEntries([]windows.EXPLICIT_ACCESS{entry}, dacl)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

// takeBack removes every grant of the report and the AppContainer itself. It can run again: what is gone stays gone.
func takeBack(report *Report) {
	all := true
	if report.Sid != "" {
		sid, err := windows.StringToSid(report.Sid)
		if err != nil {
			all = false
		} else {
			for _, grant := range report.Granted {
				if _, statErr := os.Stat(grant.Path); errors.Is(statErr, os.ErrNotExist) {
					continue
				}
				if err := setAccess(grant.Path, sid, windows.REVOKE_ACCESS, 0); err != nil {
					all = false
				}
			}
		}
	}
	report.GrantsTakenBack = all
	report.ProfileDeleted = deleteProfile(report.Name)
}

func environmentBlock(env map[string]string) *uint16 {
	keys := make([]string, 0, len(env))
	for key := range env {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool { return strings.ToUpper(keys[i]) < strings.ToUpper(keys[j]) })
	var block []uint16
	for _, key := range keys {
		entry, _ := windows.UTF16FromString(key + "=" + env[key])
		block = append(block, entry...)
	}
	block = append(block, 0)
	return &block[0]
}

func newJob(spec *Spec) (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
	if spec.MaxProcs > 0 {
		limits.BasicLimitInformation.LimitFlags |= windows.JOB_OBJECT_LIMIT_ACTIVE_PROCESS
		limits.BasicLimitInformation.ActiveProcessLimit = spec.MaxProcs
	}
	if spec.MemoryMB > 0 {
		limits.BasicLimitInformation.LimitFlags |= windows.JOB_OBJECT_LIMIT_JOB_MEMORY
		limits.JobMemoryLimit = uintptr(spec.MemoryMB << 20)
	}
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		windows.CloseHandle(job)
		return 0, fmt.Errorf("job limits: %w", err)
	}
	if spec.CPUPercent > 0 && spec.CPUPercent < 100 {
		rate := cpuRateControl{ControlFlags: jobCPURateEnable | jobCPURateHardCap, CPURate: spec.CPUPercent * 100}
		if _, err := windows.SetInformationJobObject(job, windows.JobObjectCpuRateControlInformation, uintptr(unsafe.Pointer(&rate)), uint32(unsafe.Sizeof(rate))); err != nil {
			windows.CloseHandle(job)
			return 0, fmt.Errorf("job CPU: %w", err)
		}
	}
	ui := windows.JOBOBJECT_BASIC_UI_RESTRICTIONS{UIRestrictionsClass: windows.JOB_OBJECT_UILIMIT_DESKTOP | windows.JOB_OBJECT_UILIMIT_DISPLAYSETTINGS | windows.JOB_OBJECT_UILIMIT_EXITWINDOWS | windows.JOB_OBJECT_UILIMIT_GLOBALATOMS | windows.JOB_OBJECT_UILIMIT_HANDLES | windows.JOB_OBJECT_UILIMIT_READCLIPBOARD | windows.JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS | windows.JOB_OBJECT_UILIMIT_WRITECLIPBOARD}
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectBasicUIRestrictions, uintptr(unsafe.Pointer(&ui)), uint32(unsafe.Sizeof(ui))); err != nil {
		windows.CloseHandle(job)
		return 0, fmt.Errorf("job UI: %w", err)
	}
	return job, nil
}

func activeProcesses(job windows.Handle) uint32 {
	var info jobAccounting
	if err := windows.QueryInformationJobObject(job, windows.JobObjectBasicAccountingInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)), nil); err != nil {
		return ^uint32(0)
	}
	return info.ActiveProcesses
}

func isAppContainer(process windows.Handle) bool {
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return false
	}
	defer token.Close()
	var value uint32
	var size uint32
	if err := windows.GetTokenInformation(token, tokenIsAppContainer, (*byte)(unsafe.Pointer(&value)), uint32(unsafe.Sizeof(value)), &size); err != nil {
		return false
	}
	return value != 0
}

// inheritable makes the helper's standard handles the only ones the program receives.
func inheritable() []windows.Handle {
	var handles []windows.Handle
	seen := map[windows.Handle]bool{}
	for _, which := range []uint32{windows.STD_INPUT_HANDLE, windows.STD_OUTPUT_HANDLE, windows.STD_ERROR_HANDLE} {
		handle, err := windows.GetStdHandle(which)
		if err != nil || handle == 0 || handle == windows.InvalidHandle || seen[handle] {
			continue
		}
		if windows.SetHandleInformation(handle, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT) == nil {
			seen[handle] = true
			handles = append(handles, handle)
		}
	}
	return handles
}

func stdHandle(which uint32) windows.Handle {
	handle, _ := windows.GetStdHandle(which)
	return handle
}

func run(specPath string) int {
	var spec Spec
	if err := readJSON(specPath, &spec); err != nil {
		fail(err.Error())
	}
	if spec.Name == "" || spec.Command == "" || spec.Report == "" || len(spec.Name) > 64 {
		fail("the spec needs a name of up to 64 characters, a command and a report path")
	}
	report := &Report{Name: spec.Name}
	// The watch of the parent may end the run while it works: the report changes only under mu.
	var mu sync.Mutex
	var once sync.Once
	var relays []*relay
	finish := func() {
		once.Do(func() {
			mu.Lock()
			defer mu.Unlock()
			// The pipes close before anything else is taken back: nothing reaches the host after the run.
			for _, relay := range relays {
				report.Pipes = append(report.Pipes, relay.stop())
			}
			takeBack(report)
			report.FinishedAtUnixSec = time.Now().Unix()
			_ = writeJSON(spec.Report, report)
		})
	}
	abort := func(err error) int {
		mu.Lock()
		report.Error = err.Error()
		mu.Unlock()
		finish()
		fmt.Fprintln(os.Stderr, "poda-sandbox: "+err.Error())
		return 125
	}

	// Held until the helper ends: a cleanup never takes back what a live run uses.
	lock, err := lockRun(spec.Report)
	if err != nil {
		fail("the run is already active: " + err.Error())
	}
	defer windows.CloseHandle(lock)
	own := []string{spec.Report, spec.Report + ".lock", specPath}
	for _, dir := range append(append([]string{}, spec.ReadDirs...), spec.WriteDirs...) {
		if err := checkGrant(dir, own); err != nil {
			fail(err.Error())
		}
	}
	for _, pipe := range spec.Pipes {
		if err := checkPipeRelay(pipe); err != nil {
			fail(err.Error())
		}
	}

	sid, err := appContainerSid(spec.Name)
	if err != nil {
		return abort(err)
	}
	report.Sid = sid.String()
	// The report says what to take back before anything is granted.
	for _, dir := range spec.ReadDirs {
		report.Granted = append(report.Granted, Grant{Path: dir})
	}
	for _, dir := range spec.WriteDirs {
		report.Granted = append(report.Granted, Grant{Path: dir, Write: true})
	}
	if err := writeJSON(spec.Report, report); err != nil {
		return abort(err)
	}
	for _, grant := range report.Granted {
		mask := windows.ACCESS_MASK(readAccess)
		if grant.Write {
			mask = writeAccess
		}
		if err := setAccess(grant.Path, sid, windows.GRANT_ACCESS, mask); err != nil {
			return abort(err)
		}
	}

	job, err := newJob(&spec)
	if err != nil {
		return abort(err)
	}
	defer windows.CloseHandle(job)
	if len(spec.Pipes) > 0 {
		user, err := currentUser()
		if err != nil {
			return abort(err)
		}
		for _, pipe := range spec.Pipes {
			relay, err := startRelay(pipe, user, sid, job)
			if err != nil {
				return abort(err)
			}
			mu.Lock()
			relays = append(relays, relay)
			mu.Unlock()
		}
	}

	attributes, err := windows.NewProcThreadAttributeList(3)
	if err != nil {
		return abort(err)
	}
	defer attributes.Delete()
	capabilities := securityCapabilities{AppContainerSid: sid}
	if err := attributes.Update(procThreadAttributeSecurityCapabilities, unsafe.Pointer(&capabilities), unsafe.Sizeof(capabilities)); err != nil {
		return abort(err)
	}
	// Created in the job: a helper killed at any moment after this leaves no process outside it, since the job kills
	// what it holds when its only handle closes. Assigning after creation left a window where it was outside.
	jobs := []windows.Handle{job}
	if err := attributes.Update(procThreadAttributeJobList, unsafe.Pointer(&jobs[0]), unsafe.Sizeof(jobs[0])); err != nil {
		return abort(err)
	}
	handles := inheritable()
	if len(handles) > 0 {
		if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), uintptr(len(handles))*unsafe.Sizeof(handles[0])); err != nil {
			return abort(err)
		}
	}
	startup := windows.StartupInfoEx{ProcThreadAttributeList: attributes.List()}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.Flags = windows.STARTF_USESTDHANDLES
	startup.StdInput = stdHandle(windows.STD_INPUT_HANDLE)
	startup.StdOutput = stdHandle(windows.STD_OUTPUT_HANDLE)
	startup.StdErr = stdHandle(windows.STD_ERROR_HANDLE)

	commandLine, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(append([]string{spec.Command}, spec.Args...)))
	if err != nil {
		return abort(err)
	}
	application, err := windows.UTF16PtrFromString(spec.Command)
	if err != nil {
		return abort(err)
	}
	var cwd *uint16
	if spec.Cwd != "" {
		if cwd, err = windows.UTF16PtrFromString(spec.Cwd); err != nil {
			return abort(err)
		}
	}
	env := map[string]string{}
	for key, value := range spec.Env {
		env[key] = value
	}
	if _, ok := env["SystemRoot"]; !ok {
		env["SystemRoot"] = os.Getenv("SystemRoot")
	}
	// Windows refuses an AppContainer whose environment has no LOCALAPPDATA, and points it, and TEMP, at the
	// container's own folder: the program gets a temporary folder of its own, deleted with the container.
	env["LOCALAPPDATA"] = os.Getenv("LOCALAPPDATA")
	var info windows.ProcessInformation
	flags := uint32(windows.CREATE_SUSPENDED | windows.CREATE_UNICODE_ENVIRONMENT | windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_NO_WINDOW)
	if err := windows.CreateProcess(application, commandLine, nil, nil, len(handles) > 0, flags, environmentBlock(env), cwd, &startup.StartupInfo, &info); err != nil {
		return abort(fmt.Errorf("start %s: %w", spec.Command, err))
	}
	defer windows.CloseHandle(info.Process)
	defer windows.CloseHandle(info.Thread)
	// What Windows was asked for is checked, not assumed.
	var inJob int32
	if ok, _, err := procIsProcessInJob.Call(uintptr(info.Process), uintptr(job), uintptr(unsafe.Pointer(&inJob))); ok == 0 || inJob == 0 {
		_ = windows.TerminateProcess(info.Process, 125)
		return abort(fmt.Errorf("job: the process was not created inside it: %v", err))
	}
	report.Pid = info.ProcessId
	report.AppContainer = isAppContainer(info.Process)
	if !report.AppContainer {
		_ = windows.TerminateJobObject(job, 125)
		return abort(errors.New("the program did not start inside the AppContainer"))
	}
	// PODA learns the run started only from this report: a run it cannot see is not left running.
	if err := writeJSON(spec.Report, report); err != nil {
		_ = windows.TerminateJobObject(job, 125)
		return abort(fmt.Errorf("report: %w", err))
	}

	// The helper's parent gone, the run ends too: nothing is left running alone. Without that watch it never starts.
	parent, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(os.Getppid()))
	if err != nil {
		_ = windows.TerminateJobObject(job, 125)
		return abort(fmt.Errorf("cannot watch the parent process: %w", err))
	}
	defer windows.CloseHandle(parent)
	go func() {
		_, _ = windows.WaitForSingleObject(parent, windows.INFINITE)
		_ = windows.TerminateJobObject(job, 137)
		finish()
		os.Exit(137)
	}()

	if _, err := windows.ResumeThread(info.Thread); err != nil {
		_ = windows.TerminateJobObject(job, 125)
		return abort(fmt.Errorf("resume: %w", err))
	}
	_, _ = windows.WaitForSingleObject(info.Process, windows.INFINITE)
	var code uint32
	_ = windows.GetExitCodeProcess(info.Process, &code)
	// Like a container whose first process ended: what it left running ends with it.
	left := activeProcesses(job)
	_ = windows.TerminateJobObject(job, 137)
	after := activeProcesses(job)
	for wait := 0; after != 0 && wait < 50; wait++ {
		time.Sleep(20 * time.Millisecond)
		after = activeProcesses(job)
	}
	mu.Lock()
	report.ExitCode = &code
	report.LeftOver = &left
	report.ActiveAfterKill = &after
	mu.Unlock()
	finish()
	if !report.GrantsTakenBack || !report.ProfileDeleted {
		fmt.Fprintln(os.Stderr, "poda-sandbox: could not take back everything it granted; run cleanup with the report")
	}
	return int(code)
}
