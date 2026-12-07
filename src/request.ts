import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";

export async function requestCurrent(options: RequestUrlParam, isCurrent: () => boolean): Promise<RequestUrlResponse> {
  if (!isCurrent()) throw new Error("Request cancelled.");
  try {
    const response = await requestUrl({ ...options, throw: false });
    if (!isCurrent()) throw new Error("Request cancelled.");
    return response;
  } catch (error) {
    if (!isCurrent()) throw new Error("Request cancelled.");
    throw error;
  }
}
