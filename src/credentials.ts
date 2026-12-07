import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

export function newProfile(): string { return randomBytes(16).toString("hex"); }

export class Keyring {
  private vault: string;
  private client: string;
  constructor(vaultPath: string, clientId: string, private profile: string) {
    this.vault = createHash("sha256").update(vaultPath).digest("hex");
    this.client = createHash("sha256").update(clientId).digest("hex");
  }

  private run(action: "store" | "lookup" | "clear", kind: "refresh" | "client-secret", value?: string): Promise<string> {
    if (process.platform !== "linux") return Promise.reject(new Error("Keyring unavailable"));
    const attributes = ["application", "personal-google-tasks", "vault", this.vault, "client", this.client, "profile", this.profile, "kind", kind];
    const args = action === "store" ? ["store", "--label=Personal Google Tasks", ...attributes] : [action, ...attributes];
    return new Promise((resolve, reject) => {
      const child = spawn("secret-tool", args, { stdio: ["pipe", "pipe", "ignore"], shell: false });
      let output = "";
      let finished = false;
      const finish = (ok: boolean) => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        if (ok) resolve(output.replace(/\r?\n$/, "")); else reject(new Error("Keyring unavailable"));
      };
      const timer = window.setTimeout(() => { child.kill("SIGKILL"); finish(false); }, 5000);
      child.on("error", () => finish(false));
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
        if (output.length > 65536) { child.kill("SIGKILL"); finish(false); }
      });
      child.on("close", code => finish(code === 0));
      child.stdin.on("error", () => {});
      child.stdin.end(value ?? "");
    });
  }
  store(kind: "refresh" | "client-secret", value: string): Promise<string> { return this.run("store", kind, value); }
  lookup(kind: "refresh" | "client-secret"): Promise<string> { return this.run("lookup", kind); }
  clear(kind: "refresh" | "client-secret"): Promise<string> { return this.run("clear", kind); }
}
