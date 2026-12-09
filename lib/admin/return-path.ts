import { canonicalEventHubHref } from "../event-hub-app/paths";

export const ADMIN_LOGIN_PATH = "/Admin/Login";
export const DEFAULT_ADMIN_PATH = "/Admin/Dashboard";
export const LEGACY_MFA_PATH = "/Admin/Login/TwoFactor/Verify";
const AUTH_SEGMENT = /^(?:login|logout|forgot-password|reset-password|change-password)$/i;

export function getAdminReturnPath(value: string | null | undefined, fallback = DEFAULT_ADMIN_PATH) {
  const path = value?.trim() || "";
  const pathname = path.split(/[?#]/, 1)[0];
  // Validate the decoded path before it becomes a navigation target.
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return fallback;
  }

  if (
    path.length > 300 ||
    !/^\/admin(?:\/|$)/i.test(pathname) ||
    /[\\\p{Cc}]/u.test(path) ||
    /[\\%?#\p{Cc}]/u.test(decoded) ||
    decoded.split("/").some((part) => part === "." || part === "..") ||
    AUTH_SEGMENT.test(decoded.split("/").filter(Boolean)[1] || "")
  ) {
    return fallback;
  }

  return canonicalEventHubHref(path);
}

export function adminLoginHref(next: string | null | undefined, reauthReason?: string) {
  const params = new URLSearchParams({ next: getAdminReturnPath(next) });
  if (reauthReason) {
    params.set("reason", reauthReason);
    params.set("reauth", "1");
  } else {
    params.set("signIn", "1");
  }
  return `${ADMIN_LOGIN_PATH}?${params}`;
}
