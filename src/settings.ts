import { App, PluginSettingTab, Setting } from "obsidian";
import { effectiveClientId, type StorageMode } from "./main";
import type TasksPlugin from "./main";

export class TasksSettings extends PluginSettingTab {
  constructor(app: App, private plugin: TasksPlugin) { super(app, plugin); }
  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Personal Google Tasks" });
    containerEl.createEl("p", { text: "Only refresh credentials and an optional client secret may be saved. Access tokens stay in memory; other installed plugins can access session memory." });
    new Setting(containerEl).setName("Credential storage").setDesc("Changing storage disconnects and requires a new sign-in. Unavailable storage falls back to this session only.")
      .addDropdown(dropdown => dropdown.addOption("memory", "In memory").addOption("keyring", "Linux keyring").addOption("ssh", "SSH key file").setValue(this.plugin.storageMode).onChange(async value => { await this.plugin.saveStorageMode(value as StorageMode); this.display(); }));
    if (this.plugin.storageMode === "ssh") new Setting(containerEl).setName("SSH private key path").setDesc("Absolute path outside the vault to an unencrypted, owner-only OpenSSH Ed25519 or RSA (2048+ bit) key. A dedicated key is recommended. Changing the path disconnects.")
      .addText(text => { text.setValue(this.plugin.sshPath); text.inputEl.addEventListener("change", () => { void this.plugin.saveSshPath(text.getValue()); }); });
    let secretInput: HTMLInputElement;
    new Setting(containerEl).setName("Desktop OAuth client ID override").setDesc("Leave blank to use the built-in public client. A custom ID always takes precedence, including if sign-in fails. Changing the effective client disconnects and clears the client secret.")
      .addText(text => { text.setValue(this.plugin.clientId); text.inputEl.addEventListener("change", () => {
        if (effectiveClientId(this.plugin.clientId) !== effectiveClientId(text.getValue())) secretInput.value = "";
        void this.plugin.saveClientId(text.getValue());
      }); });
    new Setting(containerEl).setName("Desktop OAuth client secret (optional)").setDesc("Only if required by Google for the current client. May be stored using the selected persistence mode after sign-in; otherwise session-only. Sign in again after changing it.")
      .addText(text => { secretInput = text.inputEl; text.inputEl.type = "password"; text.setValue(this.plugin.clientSecret).onChange(value => { void this.plugin.disconnect(); this.plugin.clientSecret = value; }); });
    new Setting(containerEl).setName("Open upcoming tasks").addButton(button => button.setButtonText("Open right sidebar").onClick(() => { void this.plugin.openView(); }));
  }
}
