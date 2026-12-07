import { ItemView, Menu, Notice, setIcon, WorkspaceLeaf } from "obsidian";
import type TasksPlugin from "./main";
import type { OAuthSession } from "./oauth";
import { localDates } from "./task-dates";
import { createTask, fetchTaskLists, fetchTasks, updateTaskStatus, Task, TaskList } from "./tasks";
import { DiagnosticError, diagnostic, failureMessage, reportFailure } from "./diagnostics";
import { CreateTaskModal } from "./create-task-modal";

export const VIEW_TYPE = "personal-google-tasks-view";

export class TasksView extends ItemView {
  private tasks: Task[] = [];
  private lists: TaskList[] = [];
  private tasksSession: OAuthSession | null = null;
  private dates: string[] = [];
  private loading = false;
  private error = "";
  private sequence = 0;
  private viewIsOpen = false;
  private timer: { window: Window; id: number } | null = null;
  private refreshPromise: Promise<void> | null = null;
  private refreshQueued = false;
  private cancelIdleWait: (() => void) | null = null;
  private idleSession: typeof this.plugin.session = null;
  private writing = false;
  private reloadAfterUpdate = false;

  constructor(leaf: WorkspaceLeaf, private plugin: TasksPlugin) { super(leaf); }
  getViewType(): string { return VIEW_TYPE; }
  getDisplayText(): string { return "Upcoming Google Tasks"; }
  getIcon(): string { return "list-todo"; }
  async onOpen(): Promise<void> { this.viewIsOpen = true; this.syncTimer(); if (this.plugin.session?.connected) await this.refresh(); else this.render(); }
  async onClose(): Promise<void> { this.stop(); }
  stop(): void { this.viewIsOpen = false; this.sequence++; this.cancelIdleWait?.(); this.cancelIdleWait = null; this.idleSession = null; this.syncTimer(); }

  private syncSession(): boolean {
    const session = this.plugin.session;
    if (this.tasksSession === session) return false;
    this.tasksSession = session;
    this.tasks = [];
    this.lists = [];
    this.dates = [];
    this.error = "";
    this.loading = false;
    this.sequence++;
    return true;
  }

  private syncTimer(): void {
    if (this.viewIsOpen && this.plugin.session?.connected) {
      if (!this.timer) {
        const owner = this.contentEl.ownerDocument.defaultView ?? window;
        this.timer = { window: owner, id: owner.setInterval(() => { void this.refresh(); }, 300_000) };
      }
    } else if (this.timer) { this.timer.window.clearInterval(this.timer.id); this.timer = null; }
  }

  async refresh(): Promise<void> {
    if (this.viewIsOpen && this.syncSession()) this.render();
    if (!this.viewIsOpen || !this.plugin.session?.connected) { this.cancelIdleWait?.(); this.cancelIdleWait = null; this.idleSession = null; this.syncTimer(); this.render(); return; }
    this.syncTimer();
    if (this.writing || this.refreshPromise) { this.refreshQueued = true; return; }
    const session = this.plugin.session;
    if (this.idleSession && this.idleSession !== session) { this.cancelIdleWait?.(); this.cancelIdleWait = null; this.idleSession = null; }
    if (!session.tryBeginOperation()) {
      if (!this.cancelIdleWait) {
        this.idleSession = session;
        this.cancelIdleWait = session.whenIdle(() => {
          this.cancelIdleWait = null;
          this.idleSession = null;
          void this.refresh();
        });
      }
      return;
    }
    this.cancelIdleWait?.();
    this.cancelIdleWait = null;
    this.idleSession = null;
    this.refreshPromise = this.loadTasks();
    try { await this.refreshPromise; } finally {
      this.refreshPromise = null;
      session.endOperation();
      if (this.refreshQueued) { this.refreshQueued = false; void this.refresh(); }
    }
  }

  preferencesChanged(): void {
    this.sequence++;
    this.tasks = [];
    this.dates = [];
    this.error = "";
    this.loading = false;
    this.render();
    void this.refresh();
  }

  private async loadTasks(): Promise<void> {
    if (!this.viewIsOpen) return;
    const session = this.plugin.session;
    if (!session?.connected) { this.render(); return; }
    const reload = this.reloadAfterUpdate;
    this.reloadAfterUpdate = false;
    const seq = ++this.sequence;
    this.loading = true;
    const previousError = this.error;
    let unchanged = false;
    this.error = "";
    const dates = localDates(this.plugin.taskRange + (this.plugin.showYesterday ? 1 : 0), this.plugin.showYesterday ? -1 : 0);
    const previousDates = this.dates;
    this.dates = dates;
    if (!this.tasks.length) this.render();
    try {
      const tasks = await fetchTasks(session, dates);
      if (seq !== this.sequence || session !== this.plugin.session) return;
      unchanged = this.tasks.length > 0 && !previousError && JSON.stringify(previousDates) === JSON.stringify(dates) && JSON.stringify(this.tasks) === JSON.stringify(tasks);
      if (!unchanged) this.tasks = tasks;
    } catch (error) {
      if (seq !== this.sequence || session !== this.plugin.session) return;
      const failure = diagnostic(error, "task-load");
      reportFailure(reload ? "reload" : "load", failure);
      const context = failure.context === "list-load" ? "Could not load task lists. " : failure.context === "task-load" ? "Could not load tasks from a list. " : "";
      this.error = (reload ? "Task updated, but the follow-up reload failed. " : "") + context + failureMessage(failure);
    } finally {
      if (seq === this.sequence && session === this.plugin.session) { this.loading = false; if (!unchanged) this.render(); }
    }
  }

  private async openCreateTaskModal(session: OAuthSession): Promise<void> {
    if (!this.viewIsOpen || this.plugin.session !== session || !session.connected || !session.canWrite) return;
    if (this.writing) { new Notice("Tasks are busy. Please retry in a moment."); return; }
    let lists = this.lists;
    if (!lists.length) {
      if (!session.tryBeginOperation()) { new Notice("Tasks are busy. Please retry in a moment."); return; }
      try {
        lists = await fetchTaskLists(session);
        if (!this.viewIsOpen || this.plugin.session !== session || !session.connected || !session.canWrite) return;
        this.lists = lists;
      } catch (error) {
        if (this.viewIsOpen && this.plugin.session === session) {
          const failure = diagnostic(error, "list-load");
          reportFailure("load", failure);
          new Notice(failureMessage(failure));
        }
        return;
      } finally {
        session.endOperation();
        if (this.refreshQueued) { this.refreshQueued = false; void this.refresh(); }
      }
    }
    if (!lists.length) { new Notice("No Google Task lists found."); return; }
    const defaultDate = localDates(1, 0)[0];
    new CreateTaskModal(this.app, lists, defaultDate, async input => {
      const isCurrent = () => this.viewIsOpen && this.plugin.session === session && this.tasksSession === session && session.connected && session.canWrite;
      if (!isCurrent()) {
        throw new Error("Reconnect and grant full Tasks permission to create tasks.");
      }
      if (this.writing || !session.tryBeginOperation()) {
        throw new Error("Tasks are busy. Please retry in a moment.");
      }
      this.writing = true;
      let created = false;
      try {
        await createTask(session, input.listId, input.title, input.due, isCurrent);
        created = true;
      } catch (error) {
        const failure = diagnostic(error, "task-create");
        reportFailure("create", failure);
        const context = failure.context === "task-create" ? "Could not create task. " : "";
        throw new Error(context + failureMessage(failure));
      } finally {
        this.writing = false;
        session.endOperation();
        if (!created && this.refreshQueued) { this.refreshQueued = false; void this.refresh(); }
      }
      if (this.viewIsOpen && this.plugin.session === session) {
        if (!input.due || !this.dates.includes(input.due)) {
          new Notice("Task created in Google Tasks (not shown in the current date range).");
        }
        this.refreshQueued = false;
        void this.refresh();
      }
    }).open();
  }

  private showMenu(button: HTMLButtonElement): void {
    const menu = new Menu();
    menu.addItem(item => item.setTitle("Refresh").setIcon("refresh-cw").onClick(() => { void this.refresh(); }));
    menu.addItem(item => item.setTitle("Disconnect").setIcon("log-out").onClick(() => { void this.plugin.disconnect(); }));
    menu.addSeparator();
    for (const [label, range] of [["Today", 1], ["Next 7 days", 7]] as const) {
      menu.addItem(item => item.setTitle(label).setChecked(this.plugin.taskRange === range).onClick(() => {
        if (!this.viewIsOpen || !this.plugin.session?.connected) return;
        this.plugin.setTaskPreferences(range, this.plugin.showYesterday);
      }));
    }
    menu.addItem(item => item.setTitle("Show yesterday").setChecked(this.plugin.showYesterday).onClick(() => {
      if (!this.viewIsOpen || !this.plugin.session?.connected) return;
      this.plugin.setTaskPreferences(this.plugin.taskRange, !this.plugin.showYesterday);
    }));
    const rect = button.getBoundingClientRect();
    menu.showAtPosition({ x: rect.right, y: rect.bottom }, button.ownerDocument);
  }

  render(): void {
    if (!this.viewIsOpen) return;
    this.syncSession();
    this.syncTimer();
    const root = this.contentEl;
    root.empty();
    root.addClass("personal-google-tasks");
    const header = root.createDiv({ cls: "personal-google-tasks-header" });
    const sidebarHeading = header.createEl("h2", { text: "Google Tasks" });
    const session = this.plugin.session;
    if (!session) {
      this.sequence++;
      this.loading = false;
      this.tasks = [];
      this.lists = [];
      this.error = "";
      root.createEl("p", { text: "Sign in to view your tasks. Linux keyring can retain refresh credentials; otherwise sign-in is session-only." });
      root.createEl("button", { text: "Sign in" }).addEventListener("click", () => { void this.plugin.signIn(); });
      return;
    }
    if (!session.connected) {
      if (this.error) {
        root.createEl("p", { text: this.error });
        root.createEl("button", { text: "Sign in again" }).addEventListener("click", () => { void this.plugin.signIn(); });
      }
      else root.createEl("p", { text: "Waiting for sign-in in your browser…" });
      root.createEl("button", { text: "Cancel / disconnect" }).addEventListener("click", () => { void this.plugin.disconnect(); });
      return;
    }
    if (!session.canWrite) root.createEl("button", { text: "Reconnect to enable task updates" }).addEventListener("click", () => { void this.plugin.signIn(); });
    const actions = header.createDiv({ cls: "personal-google-tasks-actions" });
    if (session.canWrite) {
      const addButton = actions.createEl("button", { cls: "personal-google-tasks-add clickable-icon", attr: { "aria-label": "Add task", type: "button", title: "Add task" } });
      setIcon(addButton, "plus");
      addButton.addEventListener("click", () => { void this.openCreateTaskModal(session); });
    }
    const button = actions.createEl("button", { cls: "personal-google-tasks-menu clickable-icon", attr: { "aria-label": "Task options", "aria-haspopup": "menu", type: "button", title: "Task options" } });
    setIcon(button, "settings");
    button.addEventListener("click", () => this.showMenu(button));
    if (this.loading && !this.tasks.length) { root.createEl("p", { text: "Loading tasks…" }); return; }
    if (this.error) { root.createEl("p", { text: this.error }); if (!this.tasks.length) return; }
    if (!this.tasks.length) {
      const period = this.plugin.taskRange === 1 ? "today" : "in the next seven days";
      root.createEl("p", { text: this.plugin.showYesterday ? `No tasks due yesterday or ${period}.` : `No tasks due ${period}.` });
      return;
    }
    const visibleTasks = this.tasks.filter(task => this.dates.includes(task.due));
    const visibleLists = new Map(visibleTasks.map(task => [task.listId, task.list]));
    if (visibleLists.size === 1) sidebarHeading.setText(visibleTasks[0].list);
    const [yesterday, today, tomorrow] = localDates(3, -1);
    for (const date of this.dates) {
      const tasks = visibleTasks.filter(task => task.due === date);
      if (!tasks.length) continue;
      const [year, month, day] = date.split("-").map(Number);
      const heading = date === yesterday ? "Yesterday" : date === today ? "Today" : date === tomorrow ? "Tomorrow" : new Date(year, month - 1, day).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
      root.createEl("h3", { text: heading, cls: "personal-google-tasks-date" });
      const list = root.createEl("ul", { cls: "personal-google-tasks-list" });
      for (const task of tasks) {
        const row = list.createEl("li", { cls: "personal-google-tasks-row" });
        const checkbox = row.createEl("input", { attr: { type: "checkbox", "aria-label": `Mark ${task.title} ${task.status === "completed" ? "incomplete" : "complete"}` } });
        checkbox.checked = task.status === "completed";
        const content = row.createDiv({ cls: "personal-google-tasks-content" });
        const title = content.createDiv({ text: task.title });
        title.toggleClass("personal-google-tasks-completed", checkbox.checked);
        checkbox.addEventListener("change", () => {
          const status = checkbox.checked ? "completed" : "needsAction";
          checkbox.checked = task.status === "completed";
          const isCurrent = () => this.viewIsOpen && this.plugin.session === session && this.tasksSession === session && this.tasks.includes(task);
          if (!isCurrent() || this.writing) return;
          if (this.loading || this.refreshPromise) { new Notice("Tasks are refreshing. Please retry in a moment."); return; }
          if (!session.canWrite) { reportFailure("update", new DiagnosticError("permission", "denied")); this.error = "Reconnect and grant full Tasks permission to update tasks."; this.render(); return; }
          if (!session.tryBeginOperation()) { new Notice("Tasks are busy. Please retry in a moment."); return; }
          this.writing = true;
          this.sequence++;
          this.loading = false;
          checkbox.disabled = true;
          void updateTaskStatus(session, task, status, isCurrent).then(() => {
            if (!this.viewIsOpen || session !== this.plugin.session) return;
            if (this.refreshQueued) this.reloadAfterUpdate = true;
            task.status = status;
            checkbox.checked = status === "completed";
            checkbox.setAttribute("aria-label", `Mark ${task.title} ${status === "completed" ? "incomplete" : "complete"}`);
            title.toggleClass("personal-google-tasks-completed", checkbox.checked);
          }).catch(error => {
            if (this.viewIsOpen && session === this.plugin.session) {
              const failure = diagnostic(error, "task-update");
              reportFailure("update", failure);
              this.error = (failure.context === "task-update" ? "Could not update task. " : "") + failureMessage(failure);
              this.render();
            }
          }).finally(() => {
            this.writing = false;
            session.endOperation();
            checkbox.disabled = false;
            if (this.refreshQueued) { this.refreshQueued = false; void this.refresh(); }
          });
        });
        content.createDiv({ text: task.list, cls: "personal-google-tasks-list-name" });
      }
    }
  }
}
