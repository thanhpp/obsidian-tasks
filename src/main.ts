import { FileSystemAdapter, Plugin, WorkspaceLeaf, Notice } from "obsidian";
import { OAuthSession } from "./oauth";
import { diagnostic, failureMessage, reportFailure, reportSshFailure, SshPermissionError, type SshStage } from "./diagnostics";
import { Keyring, newProfile } from "./credentials";
import { TasksView, VIEW_TYPE } from "./sidebar";
import { TasksSettings } from "./settings";
import { encryptSshCredentials, decryptSshCredentials } from "./ssh-credentials";

export const DEFAULT_CLIENT_ID = "11253101815-sneji402lk7japeaa50haq8nf4v2pl4l.apps.googleusercontent.com";

export function effectiveClientId(override: string): string { return override.trim() || DEFAULT_CLIENT_ID; }

export type StorageMode = "memory" | "keyring" | "ssh";
type Saved = { clientId: string; taskRange?: 1 | 7; showYesterday?: boolean; storageMode?: StorageMode; sshPath?: string; ciphertext?: string; profile?: string; hasSecret?: boolean; writeProfile?: string; writeClientId?: string; refreshDisabled?: boolean };
type SshRecord = { version: 1; clientId: string; profile: string; refresh: string; secret: string; writable: boolean };
export default class TasksPlugin extends Plugin {
  clientId = "";
  clientSecret = "";
  taskRange: 1 | 7 = 1;
  showYesterday = true;
  session: OAuthSession | null = null;
  storageMode: StorageMode = process.platform === "linux" ? "keyring" : "memory";
  sshPath = "";
  private ciphertext = "";
  private pendingSession: OAuthSession | null = null;
  private disposed = false;
  private generation = 0;
  private credentialEpoch = 0;
  private profile = "";
  private hasSecret = false;
  private writeProfile = "";
  private writeClientId = "";
  private refreshDisabled = false;
  private saves: Promise<void> = Promise.resolve();
  private credentialOperations: Promise<void> = Promise.resolve();

  private settingsData(): Saved {
    return { clientId: this.clientId, taskRange: this.taskRange, showYesterday: this.showYesterday, storageMode: this.storageMode, ...(this.storageMode === "ssh" && this.sshPath ? { sshPath: this.sshPath } : {}), ...(this.storageMode === "ssh" && this.ciphertext ? { ciphertext: this.ciphertext } : {}), ...(this.storageMode !== "memory" && this.profile ? { profile: this.profile, hasSecret: this.hasSecret, ...(this.refreshDisabled ? { refreshDisabled: true } : {}), ...(this.writeProfile === this.profile ? { writeProfile: this.writeProfile, writeClientId: this.writeClientId } : {}) } : {}) };
  }
  private persistSettings(epoch?: number): Promise<void> {
    const operation = this.saves.catch(() => {}).then(async () => {
      if (epoch !== undefined && (epoch !== this.credentialEpoch || this.disposed)) return;
      await this.saveData(this.settingsData());
    });
    this.saves = operation;
    return operation;
  }
  private keyring(clientId: string, profile: string): Keyring | null {
    const adapter = this.app.vault.adapter;
    if (process.platform !== "linux" || !(adapter instanceof FileSystemAdapter)) return null;
    return new Keyring(adapter.getBasePath(), clientId, profile);
  }

  async onload(): Promise<void> {
    const data = await this.loadData() as Partial<Saved> | null;
    if (typeof data?.clientId === "string") this.clientId = data.clientId.trim();
    if (data?.taskRange === 1 || data?.taskRange === 7) this.taskRange = data.taskRange;
    if (typeof data?.showYesterday === "boolean") this.showYesterday = data.showYesterday;
    if (data?.storageMode === "memory" || data?.storageMode === "keyring" || data?.storageMode === "ssh") this.storageMode = data.storageMode;
    else if (data?.storageMode !== undefined) this.storageMode = "memory";
    if (this.storageMode === "ssh" && typeof data?.sshPath === "string") this.sshPath = data.sshPath;
    if (this.storageMode === "ssh" && typeof data?.ciphertext === "string" && data.ciphertext.length <= 131072) this.ciphertext = data.ciphertext;
    this.registerView(VIEW_TYPE, leaf => new TasksView(leaf, this));
    this.addCommand({ id: "open-upcoming-tasks", name: "Open upcoming Google Tasks", callback: () => { void this.openView(); } });
    this.addSettingTab(new TasksSettings(this.app, this));
    const validProfile = typeof data?.profile === "string" && /^[a-f0-9]{32}$/.test(data.profile);
    if (this.storageMode === "ssh" && !validProfile && data && ["profile", "ciphertext", "hasSecret", "refreshDisabled", "writeProfile", "writeClientId"].some(key => Object.prototype.hasOwnProperty.call(data, key))) {
      reportSshFailure("restore", null, "metadata", "invalid");
      new Notice("Could not restore SSH credentials: saved settings are invalid. Check the storage mode and key, then sign in again.");
      return;
    }
    if (this.storageMode !== "memory" && typeof data?.profile === "string" && validProfile) {
      this.profile = data.profile;
      this.hasSecret = data.hasSecret === true;
      this.refreshDisabled = data.refreshDisabled === true;
      if (data.writeProfile === this.profile && data.writeClientId === effectiveClientId(this.clientId)) { this.writeProfile = this.profile; this.writeClientId = data.writeClientId; }
      const generation = this.generation;
      const clientId = effectiveClientId(this.clientId);
      if (this.storageMode === "ssh") {
        if ((data.hasSecret !== undefined && typeof data.hasSecret !== "boolean") || (data.refreshDisabled !== undefined && typeof data.refreshDisabled !== "boolean") || (data.writeProfile !== undefined && (data.writeProfile !== this.profile || data.writeClientId !== clientId)) || (data.writeProfile === undefined && data.writeClientId !== undefined)) {
          reportSshFailure("restore", null, "metadata", "invalid");
          new Notice("Could not restore SSH credentials: saved settings are invalid. Sign in again; credentials are session-only.");
          return;
        }
        await this.restoreSsh(clientId, generation); return;
      }
      const keyring = this.keyring(clientId, this.profile);
      try {
        if (!keyring) throw new Error("unavailable");
        const secret = this.hasSecret ? await keyring.lookup("client-secret") : "";
        if (this.hasSecret && !secret) throw new Error("unavailable");
        if (generation !== this.generation || this.disposed) return;
        this.clientSecret = secret;
        if (this.refreshDisabled) return;
        const refresh = await keyring.lookup("refresh");
        if (!refresh) throw new Error("unavailable");
        if (generation !== this.generation || this.disposed) return;
        const session = new OAuthSession(clientId, secret, refresh);
        const epoch = ++this.credentialEpoch;
        this.session = session;
        session.setRefreshHandler(token => this.persistRotation(keyring, token, epoch, session));
        this.session.setWritePermission(this.writeProfile === this.profile && this.writeClientId === clientId);
        this.bindScopeHandler(this.session, keyring, this.profile, clientId, epoch);
        this.updateViews(true);
      } catch {
        if (generation === this.generation && !this.disposed) new Notice("Could not restore saved credentials from the keyring. Sign in again; the keyring or saved credentials may be unavailable.");
      }
    }
  }
  private vaultPath(): string {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error("SSH credential storage unavailable");
    return adapter.getBasePath();
  }
  private sshActive(session: OAuthSession, profile: string, clientId: string, epoch: number, path: string): boolean {
    return !this.disposed && this.credentialEpoch === epoch && this.session === session && this.storageMode === "ssh" && this.sshPath === path && this.profile === profile && effectiveClientId(this.clientId) === clientId;
  }
  private async restoreSsh(clientId: string, generation: number): Promise<void> {
    if (this.refreshDisabled) return;
    const profile = this.profile, path = this.sshPath, ciphertext = this.ciphertext;
    let stage: SshStage = "metadata";
    try {
      if (!path || !ciphertext) throw new Error("unavailable");
      stage = "identity";
      const raw = await decryptSshCredentials(path, this.vaultPath(), ciphertext);
      stage = "record";
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
      const r = value as Partial<SshRecord>;
      if (Object.keys(r).sort().join(",") !== "clientId,profile,refresh,secret,version,writable" || r.version !== 1 || r.clientId !== clientId || r.profile !== profile || typeof r.refresh !== "string" || !r.refresh || typeof r.secret !== "string" || !!r.secret !== this.hasSecret || typeof r.writable !== "boolean") throw new Error("invalid");
      const writable = this.writeProfile === profile && this.writeClientId === clientId;
      if (writable && !r.writable) throw new Error("invalid permission");
      if (this.disposed || generation !== this.generation || this.storageMode !== "ssh" || this.sshPath !== path || this.profile !== profile || this.refreshDisabled || effectiveClientId(this.clientId) !== clientId) return;
      this.clientSecret = r.secret;
      const session = new OAuthSession(clientId, r.secret, r.refresh);
      const epoch = ++this.credentialEpoch;
      this.session = session;
      session.setWritePermission(writable);
      this.bindSshHandlers(session, profile, clientId, epoch, path);
      this.updateViews(true);
    } catch (error) {
      if (!this.disposed && generation === this.generation) {
        reportSshFailure("restore", error, stage, stage === "identity" ? "unavailable" : "invalid");
        new Notice("Could not restore SSH credentials: age, ssh-keygen, the key, or saved credentials may be unavailable or invalid. Sign in again; credentials are session-only.");
      }
    }
  }
  private bindSshHandlers(session: OAuthSession, profile: string, clientId: string, epoch: number, path: string): void {
    session.setScopeNarrowedHandler(async () => {
      if (!this.sshActive(session, profile, clientId, epoch, path)) return;
      this.writeProfile = "";
      this.writeClientId = "";
      try { await this.persistSettings(epoch); }
      catch {
        if (this.sshActive(session, profile, clientId, epoch, path)) {
          new Notice("Could not save permission changes or disable stored credentials. Reconnect and fix storage before restarting.");
          throw new SshPermissionError();
        }
        throw new Error("Could not persist permission change.");
      }
      if (this.sshActive(session, profile, clientId, epoch, path)) this.updateViews();
    });
    session.setRefreshHandler(async token => {
      const failure: { stage: SshStage } = { stage: "identity" };
      const operation = this.credentialOperations.catch(() => {}).then(async () => {
        if (!this.sshActive(session, profile, clientId, epoch, path)) return;
        const record: SshRecord = { version: 1, clientId, profile, refresh: token, secret: this.clientSecret, writable: session.canWrite && this.writeProfile === profile && this.writeClientId === clientId };
        const ciphertext = await encryptSshCredentials(path, this.vaultPath(), JSON.stringify(record));
        failure.stage = "settings-write";
        const save = this.saves.catch(() => {}).then(async () => {
          if (!this.sshActive(session, profile, clientId, epoch, path)) return;
          this.ciphertext = ciphertext;
          await this.saveData(this.settingsData());
        });
        this.saves = save;
        await save;
      });
      this.credentialOperations = operation;
      try { await operation; }
      catch (error) {
        if (!this.sshActive(session, profile, clientId, epoch, path)) return;
        reportSshFailure("refresh", error, failure.stage, failure.stage === "settings-write" ? "write-failed" : "unavailable");
        this.refreshDisabled = true;
        this.writeProfile = "";
        this.writeClientId = "";
        try { await this.persistSettings(epoch); }
        catch { if (this.sshActive(session, profile, clientId, epoch, path)) { reportSshFailure("recovery", null, "settings-write", "write-failed"); new Notice("Could not disable stored credentials. Fix storage before restarting."); } }
        new Notice("Could not update SSH credentials. Credentials are session-only; sign in again after restart.");
      }
    });
  }
  private async saveSsh(session: OAuthSession, clientId: string, secret: string, refresh: string, profile: string, epoch: number, generation: number): Promise<void> {
    const path = this.sshPath;
    let stage: SshStage = "identity";
    try {
      const record: SshRecord = { version: 1, clientId, profile, refresh, secret, writable: session.canWrite };
      const ciphertext = await encryptSshCredentials(path, this.vaultPath(), JSON.stringify(record));
      stage = "settings-write";
      const save = this.saves.catch(() => {}).then(async () => {
        if (this.disposed || generation !== this.generation || this.credentialEpoch !== epoch || this.session !== session || this.storageMode !== "ssh" || this.sshPath !== path || effectiveClientId(this.clientId) !== clientId) return;
        this.profile = profile;
        this.hasSecret = !!secret;
        this.refreshDisabled = false;
        this.writeProfile = session.canWrite ? profile : "";
        this.writeClientId = session.canWrite ? clientId : "";
        this.ciphertext = ciphertext;
        await this.saveData(this.settingsData());
        if (!this.sshActive(session, profile, clientId, epoch, path)) return;
        this.bindSshHandlers(session, profile, clientId, epoch, path);
        new Notice("Google Tasks connected; encrypted refresh credentials saved.");
        this.updateViews(true);
      });
      this.saves = save;
      await save;
    } catch (error) {
      if (this.disposed || generation !== this.generation || this.credentialEpoch !== epoch || this.session !== session) return;
      reportSshFailure("save", error, stage, stage === "settings-write" ? "write-failed" : "unavailable");
      this.refreshDisabled = !!this.profile;
      this.writeProfile = "";
      this.writeClientId = "";
      try { await this.persistSettings(epoch); }
      catch { reportSshFailure("recovery", null, "settings-write", "write-failed"); new Notice("Could not disable stored credentials. Fix storage before restarting."); }
      new Notice("Could not save SSH credentials: age, ssh-keygen, the key, or settings may be unavailable. Credentials are session-only.");
      this.updateViews(true);
    }
  }
  async saveStorageMode(mode: StorageMode): Promise<void> {
    if (mode === this.storageMode) return;
    const sshRelated = mode === "ssh" || this.storageMode === "ssh";
    const pending = this.disconnect();
    const generation = this.generation;
    await pending;
    if (this.disposed || generation !== this.generation) return;
    this.storageMode = mode;
    this.clientSecret = "";
    try { await this.persistSettings(); }
    catch { if (sshRelated) reportSshFailure("settings", null, "settings-write", "write-failed"); new Notice("Could not save credential storage settings. Fix storage before restarting."); }
  }
  async saveSshPath(path: string): Promise<void> {
    path = path.trim();
    if (path === this.sshPath) return;
    const pending = this.disconnect();
    const generation = this.generation;
    await pending;
    if (this.disposed || generation !== this.generation) return;
    this.sshPath = path;
    this.clientSecret = "";
    try { await this.persistSettings(); }
    catch { reportSshFailure("settings", null, "settings-write", "write-failed"); new Notice("Could not save SSH key path. Fix storage before restarting."); }
  }
  private bindScopeHandler(session: OAuthSession, keyring: Keyring, profile: string, clientId: string, epoch: number): void {
    session.setScopeNarrowedHandler(async () => {
      if (epoch !== this.credentialEpoch || this.session !== session || this.profile !== profile || effectiveClientId(this.clientId) !== clientId || this.disposed) return;
      this.writeProfile = "";
      this.writeClientId = "";
      try { await this.persistSettings(epoch); }
      catch {
        if (epoch !== this.credentialEpoch || this.session !== session || this.disposed) return;
        // If settings cannot record the downgrade, prevent restoration of this refresh token.
        try { await this.clearStoredRefresh(keyring); }
        catch { new Notice("Could not save permission changes or disable stored credentials. Reconnect and fix storage before restarting."); }
        throw new Error("Could not persist permission change.");
      }
      if (epoch === this.credentialEpoch && this.session === session) this.updateViews();
    });
  }

  private clearStoredRefresh(keyring: Keyring): Promise<void> {
    const operation = this.credentialOperations.catch(() => {}).then(async () => { await keyring.clear("refresh"); });
    this.credentialOperations = operation;
    return operation;
  }
  private async persistRotation(keyring: Keyring, token: string, epoch: number, session: OAuthSession): Promise<void> {
    const operation = this.credentialOperations.catch(() => {}).then(async () => {
      if (epoch !== this.credentialEpoch || this.session !== session || this.disposed) return;
      await keyring.store("refresh", token);
    });
    this.credentialOperations = operation;
    try { await operation; }
    catch {
      if (epoch !== this.credentialEpoch || this.session !== session || this.disposed) return;
      this.refreshDisabled = !!this.profile;
      this.writeProfile = "";
      this.writeClientId = "";
      try { await this.persistSettings(epoch); }
      catch {
        if (epoch !== this.credentialEpoch || this.session !== session || this.disposed) return;
        try { await this.clearStoredRefresh(keyring); }
        catch { new Notice("Could not disable stored credentials. Fix storage before restarting."); }
      }
      new Notice("Could not update Linux keyring. Credentials are session-only; sign in again after restart.");
    }
  }
  async saveClientId(value: string): Promise<void> {
    const override = value.trim();
    if (this.clientId === override) return;
    const changedIdentity = effectiveClientId(this.clientId) !== effectiveClientId(override);
    const pending = changedIdentity ? this.disconnect() : Promise.resolve();
    if (changedIdentity) this.clientSecret = "";
    this.clientId = override;
    await this.persistSettings();
    await pending;
  }
  setTaskPreferences(range: 1 | 7, showYesterday: boolean): void {
    if (this.taskRange === range && this.showYesterday === showYesterday) return;
    this.taskRange = range;
    this.showYesterday = showYesterday;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof TasksView) leaf.view.preferencesChanged();
    }
    void this.persistSettings().catch(() => { new Notice("Could not save task display preferences. They may reset after restarting."); });
  }
  async openView(): Promise<void> {
    let leaf: WorkspaceLeaf | null = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0] ?? null;
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      if (!leaf) { new Notice("Could not open the right sidebar."); return; }
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
  }
  async signIn(): Promise<void> {
    this.pendingSession?.cancel();
    const previous = this.session;
    const oldProfile = this.profile;
    const current = ++this.generation;
    const clientId = effectiveClientId(this.clientId);
    const secret = this.clientSecret;
    const session = new OAuthSession(clientId, secret);
    this.pendingSession = session;
    try {
      await session.signIn();
      if (this.pendingSession === session) this.pendingSession = null;
      if (this.disposed || current !== this.generation) { session.cancel(); return; }
      let installed = false;
      let sshInstallWrite = false;
      let epoch = 0;
      // Install only at the head of the serialized save queue: an older in-flight
      // save must finish before the active credential epoch can change.
      const install = this.saves.catch(() => {}).then(async () => {
        if (this.disposed || current !== this.generation) return;
        epoch = ++this.credentialEpoch;
        previous?.cancel();
        this.session = session;
        this.refreshDisabled = !!this.profile;
        this.writeProfile = "";
        this.writeClientId = "";
        installed = true;
        this.updateViews();
        sshInstallWrite = this.storageMode === "ssh";
        await this.saveData(this.settingsData());
      });
      this.saves = install;
      try { await install; }
      catch {
        if (sshInstallWrite && !this.disposed && current === this.generation && this.storageMode === "ssh") reportSshFailure("save", null, "settings-write", "write-failed");
        const oldKeyring = oldProfile && this.storageMode === "keyring" ? this.keyring(clientId, oldProfile) : null;
        try { if (oldKeyring) await this.clearStoredRefresh(oldKeyring); else if (oldProfile) throw new Error("unavailable"); }
        catch { new Notice("Could not disable old stored credentials. Fix storage before restarting."); }
      }
      if (!installed) { session.cancel(); return; }
      if (this.disposed || current !== this.generation) return;
      const refresh = session.getRefreshToken();
      const profile = newProfile();
      const keyring = this.storageMode === "keyring" ? this.keyring(clientId, profile) : null;
      if (!refresh) { new Notice("Google did not provide a refresh token. Sign in again after restarting Obsidian."); this.updateViews(true); return; }
      if (this.storageMode === "memory") { this.updateViews(true); return; }
      if (this.storageMode === "ssh") { await this.saveSsh(session, clientId, secret, refresh, profile, epoch, current); return; }
      if (!keyring) { new Notice(process.platform === "linux" ? "Could not save credentials to the Linux keyring. Sign in again after restarting Obsidian." : "Credentials are session-only on this platform. Sign in again after restarting Obsidian."); this.updateViews(true); return; }
      let keyringSaved = false;
      try {
        await keyring.store("refresh", refresh);
        if (secret) await keyring.store("client-secret", secret);
        keyringSaved = true;
        if (this.disposed || current !== this.generation) { await Promise.allSettled([keyring.clear("refresh"), keyring.clear("client-secret")]); return; }
        this.profile = profile;
        this.hasSecret = !!secret;
        this.refreshDisabled = false;
        session.setRefreshHandler(token => this.persistRotation(keyring, token, epoch, session));
        this.bindScopeHandler(session, keyring, profile, clientId, epoch);
        this.writeProfile = session.canWrite ? profile : "";
        this.writeClientId = session.canWrite ? clientId : "";
        await this.persistSettings(epoch);
        if (this.disposed || current !== this.generation) return;
        new Notice("Google Tasks connected; refresh credentials saved in the Linux keyring.");
        this.updateViews(true);
      } catch {
        if (this.disposed || current !== this.generation) { await Promise.allSettled([keyring.clear("refresh"), keyring.clear("client-secret")]); return; }
        this.profile = oldProfile;
        this.hasSecret = !!secret && !!oldProfile;
        this.refreshDisabled = !!oldProfile;
        this.writeProfile = "";
        this.writeClientId = "";
        try { await this.persistSettings(); } catch { /* The old refresh token was invalidated above if needed. */ }
        await Promise.allSettled([keyring.clear("refresh"), keyring.clear("client-secret")]);
        new Notice(keyringSaved ? "Could not save credential settings. Credentials are session-only; sign in again after restarting Obsidian." : "Could not save credentials to the Linux keyring. Sign in again after restarting Obsidian.");
        this.updateViews(true);
      }
    } catch (error) {
      if (this.pendingSession === session) this.pendingSession = null;
      if (this.disposed || current !== this.generation) return;
      session.cancel();
      const failure = diagnostic(error, "token-exchange");
      reportFailure("sign-in", failure);
      new Notice(failureMessage(failure));
      this.updateViews();
    }
  }
  async disconnect(): Promise<void> {
    this.generation++;
    const generation = this.generation;
    const sshDisconnect = this.storageMode === "ssh";
    this.credentialEpoch++;
    this.pendingSession?.cancel();
    this.pendingSession = null;
    this.session?.cancel();
    this.session = null;
    const keyring = this.storageMode === "keyring" && this.profile ? this.keyring(effectiveClientId(this.clientId), this.profile) : null;
    this.profile = "";
    this.ciphertext = "";
    this.hasSecret = false;
    this.writeProfile = "";
    this.writeClientId = "";
    this.refreshDisabled = false;
    this.updateViews();
    let saved = true;
    try { await this.persistSettings(); } catch {
      saved = false;
      if (sshDisconnect && !this.disposed && generation === this.generation && this.storageMode === "ssh") reportSshFailure("settings", null, "settings-write", "write-failed");
    }
    if (keyring) {
      const results = await Promise.allSettled([this.clearStoredRefresh(keyring), keyring.clear("client-secret")]);
      if (!saved && results[0].status === "rejected") new Notice("Could not disable stored credentials. Fix storage before restarting.");
      else if (results.some(result => result.status === "rejected")) new Notice("Could not remove all old keyring credentials. Remove orphaned entries using your keyring manager.");
    } else if (!saved) new Notice("Could not disable stored credentials. Fix storage before restarting.");
  }
  updateViews(refresh = false): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof TasksView) {
        if (refresh) void leaf.view.refresh(); else leaf.view.render();
      }
    }
  }
  onunload(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (leaf.view instanceof TasksView) leaf.view.stop();
    this.disposed = true;
    this.generation++;
    this.credentialEpoch++;
    this.pendingSession?.cancel();
    this.pendingSession = null;
    this.session?.cancel();
    this.session = null;
    this.clientSecret = "";
  }
}
