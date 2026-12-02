import { App, Modal } from "obsidian";
import type { TaskList } from "./tasks";
import { isValidLocalDate } from "./task-dates";

export type CreateTaskInput = { listId: string; title: string; due?: string };

export class CreateTaskModal extends Modal {
  constructor(
    app: App,
    private readonly lists: TaskList[],
    private readonly defaultDate: string,
    private readonly onSubmit: (input: CreateTaskInput) => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("New Google Task");
    const { contentEl } = this;
    contentEl.empty();

    const form = contentEl.createEl("form", { cls: "personal-google-tasks-modal-form" });

    const titleField = form.createDiv({ cls: "personal-google-tasks-modal-field" });
    titleField.createEl("label", { text: "Title", attr: { for: "personal-google-tasks-title" } });
    const titleInput = titleField.createEl("input", {
      attr: { id: "personal-google-tasks-title", type: "text", placeholder: "Task title", required: "true" },
    });

    const listField = form.createDiv({ cls: "personal-google-tasks-modal-field" });
    listField.createEl("label", { text: "List", attr: { for: "personal-google-tasks-list" } });
    const listSelect = listField.createEl("select", { attr: { id: "personal-google-tasks-list" } });
    for (const list of this.lists) {
      listSelect.createEl("option", { text: list.title, attr: { value: list.id } });
    }
    if (this.lists.length > 0) listSelect.value = this.lists[0].id;

    const dueField = form.createDiv({ cls: "personal-google-tasks-modal-field" });
    dueField.createEl("label", { text: "Due date", attr: { for: "personal-google-tasks-due" } });
    const dueRow = dueField.createDiv({ cls: "personal-google-tasks-modal-date-row" });
    const dueInput = dueRow.createEl("input", { attr: { id: "personal-google-tasks-due", type: "text", placeholder: "YYYY/MM/DD" } });
    dueInput.value = this.defaultDate.replace(/-/g, "/");
    const clearButton = dueRow.createEl("button", { text: "Clear", attr: { type: "button" } });

    const errorEl = form.createDiv({ cls: "personal-google-tasks-modal-error", attr: { role: "alert" } });

    const footer = form.createDiv({ cls: "personal-google-tasks-modal-footer" });
    const cancelButton = footer.createEl("button", { text: "Cancel", attr: { type: "button" } });
    const submitButton = footer.createEl("button", { text: "Create", cls: "mod-cta", attr: { type: "submit" } });

    let submitting = false;
    const syncState = () => {
      titleInput.disabled = submitting;
      listSelect.disabled = submitting;
      dueInput.disabled = submitting;
      clearButton.disabled = submitting || !dueInput.value;
      cancelButton.disabled = submitting;
      submitButton.disabled = submitting || !titleInput.value.trim() || !listSelect.value;
    };

    titleInput.addEventListener("input", () => { errorEl.setText(""); syncState(); });
    listSelect.addEventListener("change", () => { errorEl.setText(""); syncState(); });
    dueInput.addEventListener("input", () => { errorEl.setText(""); syncState(); });
    clearButton.addEventListener("click", () => {
      dueInput.value = "";
      errorEl.setText("");
      syncState();
    });
    cancelButton.addEventListener("click", () => {
      if (!submitting) this.close();
    });

    form.addEventListener("submit", event => {
      event.preventDefault();
      if (submitting) return;
      const title = titleInput.value.trim();
      const listId = listSelect.value;
      if (!title || !listId) { syncState(); return; }
      const dueText = dueInput.value;
      const due = dueText ? dueText.replace(/\//g, "-") : undefined;
      if (dueText && (!/^\d{4}\/\d{2}\/\d{2}$/.test(dueText) || !due || !isValidLocalDate(due))) {
        errorEl.setText("Enter a valid due date in YYYY/MM/DD format.");
        return;
      }
      submitting = true;
      errorEl.setText("");
      syncState();
      void this.onSubmit({ listId, title, due }).then(() => {
        this.close();
      }).catch((error: unknown) => {
        submitting = false;
        errorEl.setText(error instanceof Error && error.message ? error.message : "Could not create task. Please retry or reconnect.");
        syncState();
      });
    });

    syncState();
    titleInput.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
