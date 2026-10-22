/** Post-login destination: only app-relative paths; anything else (open redirect) falls back to `/`. */
export function safeNext(value: string | null | undefined): string {
  if (typeof value !== "string" || value === "" || !value.startsWith("/")) {
    return "/";
  }
  if (value.startsWith("//") || value.includes("\\") || /[\u0000-\u001f]/.test(value)) {
    return "/";
  }
  if (value === "/login" || value.startsWith("/login?") || value.startsWith("/login/")) {
    return "/";
  }
  return value;
}
