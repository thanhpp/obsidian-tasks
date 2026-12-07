import { App, PluginSettingTab, Setting, type SettingDefinitionItem } from "obsidian";
import { effectiveClientId, type StorageMode } from "./main";
import type TasksPlugin from "./main";

export class TasksSettings extends PluginSettingTab {
  constructor(app: App, private plugin: TasksPlugin) { super(app, plugin); }
  private secretInput: HTMLInputElement | undefined;

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      { name: "Credential privacy", desc: "Only refresh credentials and an optional client secret may be saved. Access tokens stay in memory; other installed plugins can access session memory." },
      { name: "Credential storage", render: setting => this.renderStorage(setting, () => this.update()) },
      { name: "SSH private key path", visible: () => this.plugin.storageMode === "ssh", render: setting => this.renderSsh(setting) },
      { name: "Desktop OAuth client ID override", render: setting => this.renderClientId(setting) },
      { name: "Desktop OAuth client secret (optional)", render: setting => this.renderSecret(setting) },
      { name: "Open upcoming tasks", render: setting => this.renderOpen(setting) },
    ];
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("p", { text: "Only refresh credentials and an optional client secret may be saved. Access tokens stay in memory; other installed plugins can access session memory." });
    this.renderStorage(new Setting(containerEl), () => this.display());
    if (this.plugin.storageMode === "ssh") this.renderSsh(new Setting(containerEl));
    this.renderClientId(new Setting(containerEl));
    this.renderSecret(new Setting(containerEl));
    this.renderOpen(new Setting(containerEl));
  }

  private renderStorage(setting: Setting, refresh: () => void): void {
    setting.setName("Credential storage").setDesc("Changing storage disconnects and requires a new sign-in. Unavailable storage falls back to this session only.")
      .addDropdown(dropdown => dropdown.addOption("memory", "In memory").addOption("keyring", "Linux keyring").addOption("ssh", "SSH key file").setValue(this.plugin.storageMode).onChange(async value => { await this.plugin.saveStorageMode(value as StorageMode); refresh(); }));
  }
  private renderSsh(setting: Setting): void {
    setting.setName("SSH private key path").setDesc("Absolute path outside the vault to an unencrypted, owner-only OpenSSH Ed25519 or RSA (2048+ bit) key. A dedicated key is recommended. Changing the path disconnects.")
      .addText(text => { text.setValue(this.plugin.sshPath); text.inputEl.addEventListener("change", () => { void this.plugin.saveSshPath(text.getValue()); }); });
  }
  private renderClientId(setting: Setting): void {
    setting.setName("Desktop OAuth client ID override").setDesc("Leave blank to use the built-in public client. A custom ID always takes precedence, including if sign-in fails. Changing the effective client disconnects and clears the client secret.")
      .addText(text => { text.setValue(this.plugin.clientId); text.inputEl.addEventListener("change", () => {
        if (effectiveClientId(this.plugin.clientId) !== effectiveClientId(text.getValue())) if (this.secretInput) this.secretInput.value = "";
        void this.plugin.saveClientId(text.getValue());
      }); });
  }
  private renderSecret(setting: Setting): void {
    setting.setName("Desktop OAuth client secret (optional)").setDesc("Only if required by Google for the current client. May be stored using the selected persistence mode after sign-in; otherwise session-only. Sign in again after changing it.")
      .addText(text => { this.secretInput = text.inputEl; text.inputEl.type = "password"; text.setValue(this.plugin.clientSecret).onChange(value => { void this.plugin.disconnect(); this.plugin.clientSecret = value; }); });
  }
  private renderOpen(setting: Setting): void {
    setting.setName("Open upcoming tasks").addButton(button => button.setButtonText("Open right sidebar").onClick(() => { void this.plugin.openView(); }));
  }
}
