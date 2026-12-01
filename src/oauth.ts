import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, Server } from "node:http";

const SCOPE = "https://www.googleapis.com/auth/tasks";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const { shell } = require("electron") as { shell: { openExternal(url: string): Promise<void> } };

type TokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };

export class OAuthSession {
  private accessToken = "";
  private refreshToken = "";
  private expiresAt = 0;
  private controller = new AbortController();
  private server: Server | null = null;
  private cancelPending: (() => void) | null = null;
  private writable = false;
  private onScopeNarrowed: (() => Promise<void>) | null = null;
  private operationActive = false;
  private idleListeners = new Set<() => void>();
  private tokenPromise: Promise<string> | null = null;

  constructor(private clientId: string, private clientSecret: string, refreshToken = "", private onRefresh?: (token: string) => Promise<void>) { this.refreshToken = refreshToken; }

  get canWrite(): boolean { return this.writable; }
  setWritePermission(value: boolean): void { this.writable = value; }

  tryBeginOperation(): boolean {
    if (this.operationActive) return false;
    this.operationActive = true;
    return true;
  }
  endOperation(): void {
    this.operationActive = false;
    const listeners = [...this.idleListeners];
    this.idleListeners.clear();
    for (const listener of listeners) queueMicrotask(listener);
  }
  whenIdle(listener: () => void): () => void {
    this.idleListeners.add(listener);
    return () => this.idleListeners.delete(listener);
  }

  get connected(): boolean { return !!this.refreshToken || !!this.accessToken; }

  cancel(): void {
    this.controller.abort();
    this.cancelPending?.();
    this.server?.close();
    this.server = null;
    this.accessToken = "";
    this.refreshToken = "";
    this.expiresAt = 0;
    this.clientSecret = "";
  }

  private async tokenRequest(params: URLSearchParams): Promise<TokenResponse> {
    params.set("client_id", this.clientId);
    if (this.clientSecret) params.set("client_secret", this.clientSecret);
    const response = await fetch(TOKEN_URL, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params, signal: this.controller.signal,
    });
    if (!response.ok) throw new Error("Authorization expired or failed. Please sign in again.");
    const result = await response.json() as TokenResponse;
    if (this.controller.signal.aborted) throw new Error("Sign-in cancelled.");
    if (!result.access_token || typeof result.expires_in !== "number") throw new Error("Invalid authorization response. Please sign in again.");
    // RFC 6749 sections 5.1 and 6: omitted scope means identical to the requested scope.
    const scope = result.scope;
    const authorization = params.get("grant_type") === "authorization_code";
    if (authorization && scope !== undefined && !scope.split(/\s+/).includes(SCOPE)) throw new Error("Full Tasks permission was not granted. Reconnect and grant access.");
    if (!authorization && scope !== undefined && !scope.split(/\s+/).includes(SCOPE)) {
      this.writable = false;
      if (this.onScopeNarrowed) await this.onScopeNarrowed();
      if (this.controller.signal.aborted) throw new Error("Sign-in cancelled.");
    }
    if (authorization) this.writable = true;
    this.accessToken = result.access_token;
    this.expiresAt = Date.now() + result.expires_in * 1000;
    if (result.refresh_token) {
      this.refreshToken = result.refresh_token;
      if (this.onRefresh) await this.onRefresh(result.refresh_token);
    }
    return result;
  }

  async signIn(): Promise<void> {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(32).toString("base64url");
    const code = await new Promise<{ code: string; redirect: string }>((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout>;
      const finish = (error?: Error, result?: { code: string; redirect: string }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.server?.close();
        this.server = null;
        this.cancelPending = null;
        if (error) reject(error); else if (result) resolve(result);
      };
      this.cancelPending = () => finish(new Error("Sign-in cancelled."));
      this.server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/callback") { res.writeHead(404).end(); return; }
        const received = url.searchParams.get("state") ?? "";
        const validState = Buffer.byteLength(received) === Buffer.byteLength(state) && timingSafeEqual(Buffer.from(received), Buffer.from(state));
        if (!validState) { res.writeHead(400).end("Invalid authorization response."); return; }
        const authCode = url.searchParams.get("code");
        if (!authCode) { res.writeHead(400).end("Sign-in was not completed. You may close this tab."); finish(new Error("Sign-in was cancelled or denied.")); return; }
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end("Sign-in received. You may close this tab.");
        const address = this.server?.address();
        if (!address || typeof address === "string") { finish(new Error("Sign-in listener failed.")); return; }
        finish(undefined, { code: authCode, redirect: `http://127.0.0.1:${address.port}/callback` });
      });
      this.server.on("error", () => finish(new Error("Could not start the local sign-in listener.")));
      timer = setTimeout(() => finish(new Error("Sign-in timed out. Please try again.")), 180_000);
      this.server.listen(0, "127.0.0.1", () => {
        const address = this.server?.address();
        if (!address || typeof address === "string") { finish(new Error("Sign-in listener failed.")); return; }
        const redirect = `http://127.0.0.1:${address.port}/callback`;
        const params = new URLSearchParams({ client_id: this.clientId, redirect_uri: redirect, response_type: "code", scope: SCOPE, state, code_challenge: challenge, code_challenge_method: "S256", access_type: "offline", prompt: "consent" });
        void shell.openExternal(`https://accounts.google.com/o/oauth2/v2/auth?${params}`).catch(() => finish(new Error("Could not open the browser.")));
      });
    });
    await this.tokenRequest(new URLSearchParams({ code: code.code, redirect_uri: code.redirect, code_verifier: verifier, grant_type: "authorization_code" }));
  }

  async token(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.accessToken && Date.now() < this.expiresAt - 60_000) return this.accessToken;
    if (!this.refreshToken) throw new Error("Please sign in again to reconnect Google Tasks.");
    if (!this.tokenPromise) {
      this.tokenPromise = this.tokenRequest(new URLSearchParams({ refresh_token: this.refreshToken, grant_type: "refresh_token" }))
        .then(result => result.access_token!)
        .catch(() => { this.accessToken = ""; this.refreshToken = ""; throw new Error("Session expired. Please sign in again."); })
        .finally(() => { this.tokenPromise = null; });
    }
    return this.tokenPromise;
  }

  setScopeNarrowedHandler(handler: () => Promise<void>): void { this.onScopeNarrowed = handler; }

  setRefreshHandler(handler: (token: string) => Promise<void>): void { this.onRefresh = handler; }

  getRefreshToken(): string { return this.refreshToken; }

  get signal(): AbortSignal { return this.controller.signal; }
}
