import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { SshDiagnosticError, type SshReason, type SshStage } from "./diagnostics";

const LIMIT = 128 * 1024;
const TIMEOUT = 5000;
const unavailable = (stage: SshStage = "identity", reason: SshReason = "unavailable") => new SshDiagnosticError(stage, reason);

function outsideVault(key: string, vault: string): boolean {
  const path = relative(vault, key);
  return path !== "" && (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path));
}

// Pin the identity inode for both commands; neither command reopens the selected path.
async function identity(keyPath: string, vaultPath: string): Promise<FileHandle> {
  if (process.platform !== "linux" || typeof process.geteuid !== "function") throw unavailable("identity", "unsupported");
  if (!isAbsolute(keyPath) || resolve(keyPath) !== keyPath) throw unavailable("identity", "invalid-path");
  const uid = process.geteuid();
  const vault = await realpath(vaultPath);
  if (await realpath(keyPath) !== keyPath || !outsideVault(keyPath, vault)) throw unavailable("identity", "invalid-path");
  const keyStat = await lstat(keyPath);
  if (!keyStat.isFile() || keyStat.isSymbolicLink() || keyStat.uid !== uid || (keyStat.mode & 0o077) !== 0) throw unavailable("identity", "invalid-key");
  // A hostile writable ancestor could replace a path between validation and open.
  for (let dir = dirname(keyPath); ; dir = dirname(dir)) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o022) !== 0) throw unavailable("identity", "unsafe-directory");
    if (dirname(dir) === dir) break;
  }
  const handle = await open(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const pinnedPath = await realpath(`/proc/self/fd/${handle.fd}`);
    if (!opened.isFile() || opened.dev !== keyStat.dev || opened.ino !== keyStat.ino || opened.uid !== uid || (opened.mode & 0o077) !== 0 || pinnedPath !== keyPath || !outsideVault(pinnedPath, vault)) throw unavailable("identity", "identity-changed");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function run(command: string, args: string[], input: string, handle: FileHandle, stage: SshStage): Promise<string> {
  if (Buffer.byteLength(input) > LIMIT) return Promise.reject(unavailable(stage, "size"));
  return new Promise((resolveOutput, reject) => {
    let done = false;
    let size = 0;
    const chunks: Buffer[] = [];
    let child: ReturnType<typeof spawn>;
    try { child = spawn(command, args, {
      shell: false,
      detached: true,
      stdio: ["pipe", "pipe", "ignore", handle.fd],
      env: { PATH: process.env.PATH || "/usr/bin:/bin", LANG: "C" },
    }); } catch { reject(unavailable(stage, "spawn")); return; }
    const finish = (reason?: SshReason) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      if (!reason) resolveOutput(Buffer.concat(chunks).toString("utf8"));
      else reject(unavailable(stage, reason));
    };
    const timer = window.setTimeout(() => { child.kill("SIGKILL"); finish("timeout"); }, TIMEOUT);
    child.on("error", () => finish("spawn"));
    child.stdout!.on("error", () => { child.kill("SIGKILL"); finish("io"); });
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > LIMIT) { child.kill("SIGKILL"); finish("size"); }
      else chunks.push(chunk);
    });
    child.on("close", code => finish(code === 0 ? undefined : "nonzero"));
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
  });
}

function recipient(output: string): string {
  const match = /^(ssh-ed25519|ssh-rsa) ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?\r?\n?$/.exec(output);
  if (!match) throw unavailable("key-validation", "invalid");
  const data = Buffer.from(match[2], "base64");
  if (data.toString("base64") !== match[2]) throw unavailable("key-validation", "invalid");
  let offset = 0;
  const field = (): Buffer => {
    if (offset + 4 > data.length) throw unavailable("key-validation", "invalid");
    const length = data.readUInt32BE(offset);
    offset += 4;
    if (length > data.length - offset) throw unavailable("key-validation", "invalid");
    const value = data.subarray(offset, offset + length);
    offset += length;
    return value;
  };
  if (field().toString("ascii") !== match[1]) throw unavailable("key-validation", "invalid");
  if (match[1] === "ssh-ed25519") {
    if (field().length !== 32) throw unavailable("key-validation", "invalid");
  } else {
    const exponent = field();
    const modulus = field();
    if (!exponent.length || (exponent[0] & 0x80) !== 0 || !modulus.length || (modulus[0] & 0x80) !== 0) throw unavailable("key-validation", "invalid");
    let index = 0;
    while (index < modulus.length && modulus[index] === 0) index++;
    const bits = index === modulus.length ? 0 : (modulus.length - index - 1) * 8 + (32 - Math.clz32(modulus[index]));
    if (bits < 2048) throw unavailable("key-validation", "invalid");
  }
  if (offset !== data.length) throw unavailable("key-validation", "invalid");
  return `${match[1]} ${match[2]}`;
}

async function withIdentity<T>(keyPath: string, vaultPath: string, action: (handle: FileHandle) => Promise<T>): Promise<T> {
  let handle: FileHandle | undefined;
  try {
    handle = await identity(keyPath, vaultPath);
    return await action(handle);
  } catch (error) {
    throw error instanceof SshDiagnosticError ? error : unavailable();
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export function encryptSshCredentials(keyPath: string, vaultPath: string, plaintext: string): Promise<string> {
  return withIdentity(keyPath, vaultPath, async handle => {
    const publicKey = recipient(await run("ssh-keygen", ["-y", "-P", "", "-f", "/proc/self/fd/3"], "", handle, "key-derivation"));
    return run("age", ["-r", publicKey, "-a"], plaintext, handle, "encrypt");
  });
}

export function decryptSshCredentials(keyPath: string, vaultPath: string, ciphertext: string): Promise<string> {
  return withIdentity(keyPath, vaultPath, async handle => {
    // Validate key type and size on restore as well as on encryption.
    recipient(await run("ssh-keygen", ["-y", "-P", "", "-f", "/proc/self/fd/3"], "", handle, "key-derivation"));
    return run("age", ["-d", "-i", "/proc/self/fd/3"], ciphertext, handle, "decrypt");
  });
}
