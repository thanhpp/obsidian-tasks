import { OAuthSession } from "./oauth";

type List = { id: string; title?: string };
type GoogleTask = { id?: string; title?: string; due?: string; status?: string; deleted?: boolean; hidden?: boolean };
type Page<T> = { items?: T[]; nextPageToken?: string };
export type Task = { id: string; listId: string; status: "completed" | "needsAction"; title: string; list: string; due: string };

export async function fetchTasks(session: OAuthSession, dates: string[]): Promise<Task[]> {
  async function get<T>(url: URL): Promise<Page<T>> {
    let response = await fetch(url, { headers: { Authorization: `Bearer ${await session.token()}` }, signal: session.signal });
    if (response.status === 401) response = await fetch(url, { headers: { Authorization: `Bearer ${await session.token(true)}` }, signal: session.signal });
    if (!response.ok) throw new Error(response.status === 401 ? "Session expired. Please sign in again." : "Could not load Google Tasks. Please try again.");
    return await response.json() as Page<T>;
  }
  async function pages<T>(url: URL): Promise<T[]> {
    const items: T[] = [];
    do {
      const page = await get<T>(url);
      items.push(...(page.items ?? []));
      if (page.nextPageToken) url.searchParams.set("pageToken", page.nextPageToken);
      else break;
    } while (true);
    return items;
  }
  const listsUrl = new URL("https://tasks.googleapis.com/tasks/v1/users/@me/lists");
  listsUrl.searchParams.set("maxResults", "100");
  const lists = await pages<List>(listsUrl);
  const tasks: Task[] = [];
  for (const list of lists) {
    const url = new URL(`https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(list.id)}/tasks`);
    url.search = new URLSearchParams({ maxResults: "100", showCompleted: "true", showHidden: "true", showDeleted: "false" }).toString();
    for (const task of await pages<GoogleTask>(url)) {
      const due = task.due?.slice(0, 10);
      if ((task.status === "needsAction" || task.status === "completed") && task.id && !task.deleted && !task.hidden && due && dates.includes(due)) {
        tasks.push({ id: task.id, listId: list.id, status: task.status, title: task.title || "(Untitled task)", list: list.title || "(Untitled list)", due });
      }
    }
  }
  return tasks.sort((a, b) => a.list.localeCompare(b.list) || a.listId.localeCompare(b.listId) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

export async function updateTaskStatus(session: OAuthSession, task: Task, status: Task["status"], isCurrent: () => boolean = () => true): Promise<void> {
  if (!isCurrent() || !session.canWrite) throw new Error("Reconnect and grant full Tasks permission to update tasks.");
  const url = `https://tasks.googleapis.com/tasks/v1/lists/${encodeURIComponent(task.listId)}/tasks/${encodeURIComponent(task.id)}`;
  const send = async (force = false) => {
    const token = await session.token(force);
    if (!isCurrent() || !session.canWrite || session.signal.aborted) throw new Error("Reconnect and grant full Tasks permission to update tasks.");
    return fetch(url, { method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ status }), signal: session.signal });
  };
  let response = await send();
  if (response.status === 401) response = await send(true);
  if (!response.ok) throw new Error("Could not update task. Please retry.");
}
