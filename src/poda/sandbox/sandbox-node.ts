/**
 * What Node needs, inside PODA's sandbox, that an AppContainer does not give it. The script here is loaded into every
 * Node of a run through NODE_OPTIONS, with the flags each one needs (see windows-sandbox.ts).
 *
 * - Child processes. To give a child piped stdio, libuv makes a named pipe under a name of its own; an AppContainer may
 *   not create it, libuv takes the refusal for a name in use and tries the next one, forever, and the whole process
 *   hangs, timers included. Pi's `bash` tool, npm and `exec` all pipe their children's output. Each child gets files in
 *   place of those pipes, read back as streams while it runs: the caller still gets `stdout` and `stderr` as streams,
 *   `close` after the last byte, and the synchronous calls their output. What it cannot give: input piped to a running
 *   child (it reads end of file; `spawnSync` and the `exec*Sync` calls with `input` still get it) and an IPC channel
 *   (`fork`), which is refused at once instead of hanging.
 * - Real paths. `fs.realpath` reads each folder from the drive's root, which the run may not read. Refused that, it asks
 *   Windows for the path of the open file instead (`realpath.native`), which needs only the file itself.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SANDBOX_NODE_FLAGS } from "./windows-sandbox.js";

/** The variable that names the folder, writable by the run, where children's output is written. */
export const PODA_CHILD_STDIO_DIR_ENV = "PODA_STDIO_DIR";

export const PODA_SANDBOX_NODE_SCRIPT = String.raw`'use strict';
// PODA: what Node needs inside an AppContainer. Paths first: realpath without reading the drive's root.
const fs = require('node:fs');
if (process.platform === 'win32' && !fs.__podaRealpath) {
  Object.defineProperty(fs, '__podaRealpath', { value: true });
  const refused = (error) => error && (error.code === 'EPERM' || error.code === 'EACCES');
  const realpathSync = fs.realpathSync;
  const nativeSync = realpathSync.native;
  const patchedSync = function podaRealpathSync(path, options) {
    try { return realpathSync(path, options); } catch (error) { if (refused(error)) return nativeSync(path, options); throw error; }
  };
  patchedSync.native = nativeSync;
  fs.realpathSync = patchedSync;
  const realpath = fs.realpath;
  const nativeAsync = realpath.native;
  const patched = function podaRealpath(path, options, callback) {
    if (typeof options === 'function') { callback = options; options = undefined; }
    realpath(path, options, (error, resolved) => {
      if (refused(error)) return nativeAsync(path, options, callback);
      callback(error, resolved);
    });
  };
  patched.native = nativeAsync;
  fs.realpath = patched;
  const promises = fs.promises;
  const realpathPromise = promises.realpath;
  promises.realpath = async function podaRealpathPromise(path, options) {
    try { return await realpathPromise(path, options); } catch (error) { if (refused(error)) return nativeSync(path, options); throw error; }
  };
}
// Then children: a child's piped stdio hangs Node; children get files, read back as streams.
const cp = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable, Writable } = require('node:stream');
const DIR = process.env.${PODA_CHILD_STDIO_DIR_ENV};
if (process.platform === 'win32' && typeof DIR === 'string' && DIR !== '' && !cp.__podaChildStdio) {
  Object.defineProperty(cp, '__podaChildStdio', { value: true });
  const fileFor = (stream) => path.join(DIR, process.pid + '-' + crypto.randomBytes(6).toString('hex') + '-' + stream);
  const piped = (entry) => entry === undefined || entry === null || entry === 'pipe' || entry === 'overlapped';
  const entries = (stdio) => {
    const out = typeof stdio === 'string' ? [stdio, stdio, stdio] : Array.isArray(stdio) ? stdio.slice() : [];
    while (out.length < 3) out.push(undefined);
    return out;
  };
  const refuseIpc = (stdio) => {
    if (stdio.includes('ipc')) {
      throw Object.assign(new Error("PODA's sandbox gives a child no IPC channel"), { code: 'ERR_PODA_SANDBOX_IPC' });
    }
  };
  const remove = (file) => fs.rm(file, { force: true }, () => {});
  // Reads a file a child writes until the child has exited and a read begun after that finds no more bytes. As a pipe
  // would, it stops reading while what it read is not consumed; the child, unlike with a pipe, is not held back.
  const follow = (file, ended) => {
    let waiting = false;
    const stream = new Readable({
      highWaterMark: 1024 * 1024,
      read() { if (waiting) { waiting = false; step(); } },
      // A caller that destroys the stream wants no more of it: the file is let go, and the child may still close.
      destroy(error, callback) { if (!finished) abandon(); callback(error); },
    });
    const buffer = Buffer.alloc(64 * 1024);
    let fd = null, position = 0, exited = false, reading = false, finished = false, timer = null;
    const abandon = () => {
      finished = true;
      if (timer) clearTimeout(timer);
      if (fd !== null) fs.close(fd, () => remove(file)); else remove(file);
      setImmediate(ended);
    };
    const finish = (error) => {
      finished = true;
      if (timer) clearTimeout(timer);
      if (fd !== null) fs.close(fd, () => remove(file)); else remove(file);
      if (error) { stream.destroy(error); return ended(); }
      stream.push(null);
      // As with pipes, the child's close comes after its streams end, when someone reads them.
      if (stream.readableFlowing) stream.once('end', ended); else setImmediate(ended);
    };
    const step = () => {
      if (reading || finished || waiting || fd === null) return;
      if (timer) { clearTimeout(timer); timer = null; }
      reading = true;
      const afterExit = exited;
      fs.read(fd, buffer, 0, buffer.length, position, (error, bytes) => {
        reading = false;
        if (finished) return;
        if (error) return finish(error);
        if (bytes > 0) {
          position += bytes;
          if (!stream.push(Buffer.from(buffer.subarray(0, bytes)))) { waiting = true; return; }
          return setImmediate(step);
        }
        // Empty, but begun before the child exited: what it wrote last may have come after; read once more.
        if (afterExit) return finish();
        if (exited) return setImmediate(step);
        timer = setTimeout(step, 15);
      });
    };
    try { fd = fs.openSync(file, 'r'); } catch (error) { setImmediate(() => finish(error)); }
    if (fd !== null) step();
    return { stream, exit: () => { exited = true; step(); } };
  };

  const spawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function podaChildSpawn(options) {
    const stdio = entries(options && options.stdio);
    refuseIpc(stdio);
    const files = [];
    const stdinPiped = piped(stdio[0]);
    if (stdinPiped) stdio[0] = 'ignore';
    for (let index = 3; index < stdio.length; index++) if (stdio[index] === 'pipe' || stdio[index] === 'overlapped') stdio[index] = 'ignore';
    let result;
    try {
      for (const index of [1, 2]) {
        if (!piped(stdio[index])) continue;
        const file = fileFor(index);
        files[index] = { file, fd: null };
        files[index].fd = fs.openSync(file, 'w');
        stdio[index] = files[index].fd;
      }
      result = spawn.call(this, Object.assign({}, options, { stdio }));
    } catch (error) {
      for (const entry of files) if (entry) { if (entry.fd !== null) fs.closeSync(entry.fd); remove(entry.file); }
      throw error;
    }
    // The child has its own handles to the files now.
    for (const entry of files) if (entry) fs.closeSync(entry.fd);
    if (stdinPiped) {
      this.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      this.stdio[0] = this.stdin;
    }
    const followers = [];
    let open = 0, pendingClose = null;
    const emit = this.emit;
    const ended = () => { if (--open === 0 && pendingClose) emit.apply(this, ['close'].concat(pendingClose)); };
    for (const index of [1, 2]) {
      if (!files[index]) continue;
      open++;
      const follower = follow(files[index].file, ended);
      followers.push(follower);
      if (index === 1) this.stdout = follower.stream; else this.stderr = follower.stream;
      this.stdio[index] = follower.stream;
    }
    if (open > 0) {
      // As with pipes, close comes after the last byte of its output.
      this.emit = function (event, ...args) {
        if (event === 'close' && open > 0) { pendingClose = args; return true; }
        return emit.call(this, event, ...args);
      };
      if (this.pid === undefined) followers.forEach((follower) => follower.exit());
      else this.once('exit', () => followers.forEach((follower) => follower.exit()));
    }
    return result;
  };

  const spawnSync = cp.spawnSync;
  cp.spawnSync = function podaChildSpawnSync(file, args, options) {
    if (!Array.isArray(args)) { options = args; args = []; }
    options = Object.assign({}, options);
    const stdio = entries(options.stdio);
    refuseIpc(stdio);
    const files = [];
    const input = options.input;
    delete options.input;
    const maxBuffer = typeof options.maxBuffer === 'number' ? options.maxBuffer : 1024 * 1024;
    let result;
    try {
      try {
        if (piped(stdio[0])) {
          if (input !== undefined && input !== null) {
            files[0] = { file: fileFor(0), fd: null };
            fs.writeFileSync(files[0].file, input);
            files[0].fd = fs.openSync(files[0].file, 'r');
            stdio[0] = files[0].fd;
          } else stdio[0] = 'ignore';
        }
        for (const index of [1, 2]) {
          if (!piped(stdio[index])) continue;
          files[index] = { file: fileFor(index), fd: null };
          files[index].fd = fs.openSync(files[index].file, 'w');
          stdio[index] = files[index].fd;
        }
        result = spawnSync.call(cp, file, args, Object.assign(options, { stdio }));
      } finally {
        for (const entry of files) if (entry && entry.fd !== null) fs.closeSync(entry.fd);
      }
      // Output past maxBuffer is cut and reported as Node does it; the child, unlike with a pipe, was not stopped.
      const read = (index) => {
        const fd = fs.openSync(files[index].file, 'r');
        let bytes, tooLong = false;
        try {
          const size = fs.fstatSync(fd).size;
          bytes = Buffer.alloc(Math.min(size, maxBuffer));
          let at = 0;
          while (at < bytes.length) { const got = fs.readSync(fd, bytes, at, bytes.length - at, at); if (got === 0) break; at += got; }
          bytes = bytes.subarray(0, at);
          tooLong = size > maxBuffer;
        } finally {
          fs.closeSync(fd);
        }
        if (tooLong) {
          if (!result.error) result.error = Object.assign(new Error('spawnSync ' + file + ' ENOBUFS'), { code: 'ENOBUFS', errno: 'ENOBUFS', syscall: 'spawnSync ' + file, path: file, spawnargs: args });
        }
        return options.encoding && options.encoding !== 'buffer' ? bytes.toString(options.encoding) : bytes;
      };
      if (files[1]) result.stdout = read(1);
      if (files[2]) result.stderr = read(2);
    } finally {
      for (const entry of files) if (entry) fs.rmSync(entry.file, { force: true });
    }
    result.output = [null, result.stdout, result.stderr];
    return result;
  };

  // execSync and execFileSync call Node's own spawnSync, not the one above: they are rebuilt on it, as Node does them.
  const checked = (command, result, inheritStderr) => {
    if (inheritStderr && result.stderr && result.stderr.length > 0) process.stderr.write(result.stderr);
    if (!result.error && result.status === 0) return result.stdout;
    const stderr = result.stderr ? String(result.stderr) : '';
    const error = result.error || new Error('Command failed: ' + command + (stderr ? '\n' + stderr : ''));
    throw Object.assign(error, { status: result.status, signal: result.signal, output: result.output, pid: result.pid, stdout: result.stdout, stderr: result.stderr });
  };
  cp.execFileSync = function podaExecFileSync(file, args, options) {
    if (!Array.isArray(args)) { options = args; args = []; }
    options = Object.assign({}, options);
    const inheritStderr = options.stdio === undefined;
    return checked([file].concat(args).join(' '), cp.spawnSync(file, args, options), inheritStderr);
  };
  cp.execSync = function podaExecSync(command, options) {
    options = Object.assign({}, options);
    const inheritStderr = options.stdio === undefined;
    return checked(command, cp.spawnSync(command, [], Object.assign(options, { shell: options.shell || true })), inheritStderr);
  };
}
`;

/**
 * Writes the script into `dir`, a folder of its own the run is given to read, and returns the environment that loads it
 * into every Node of the run, with the flags each one needs in the sandbox. `stdioDir` must be writable by the run.
 */
export function writePodaSandboxNode(dir: string, stdioDir: string): Record<string, string> {
	mkdirSync(dir, { recursive: true });
	mkdirSync(stdioDir, { recursive: true });
	// Node looks for the nearest package.json up the folders, and the sandbox may not read the user's: one here ends it.
	writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
	const script = join(dir, "poda-sandbox-node.cjs");
	writeFileSync(script, PODA_SANDBOX_NODE_SCRIPT, "utf8");
	return {
		NODE_OPTIONS: [...SANDBOX_NODE_FLAGS, "--require", JSON.stringify(script)].join(" "),
		[PODA_CHILD_STDIO_DIR_ENV]: stdioDir,
	};
}
