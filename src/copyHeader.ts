import { announceHold } from "./rateLimit";

/**
 * Copy header for the operator's copy of an automation's message.
 *
 * A bot that serves a client sends every automation's output to all allowlisted users: the client
 * and the operator who runs the bot. The operator's copy opens with one line that says it is a copy,
 * whom the original went to and which automation sent it, so a busy operator can skim a day of
 * client traffic from the notification previews alone:
 *
 *   ↪ Copy · sent to Patrick · Monday posting pack
 *
 * Configured per bot in settings.json under telegram.copyHeader:
 *   { "operatorUserIds": [<operator's Telegram id>], "clientName": "Patrick" }
 * With no copyHeader, or when the operator is the only recipient, nothing changes.
 */

export interface CopyHeaderConfig {
  /** Telegram user ids that receive the copy (the operator). */
  operatorUserIds: number[];
  /** The client's first name as it reads in the header ("Patrick", "Joe"). */
  clientName: string;
}

/** Human title for an automation: an explicit title wins, else the job name with dashes as spaces. */
export function automationTitle(name: string, title?: string): string {
  const t = (title ?? "").trim();
  if (t) return t;
  const n = (name ?? "").trim().replace(/[-_]+/g, " ");
  return n || "Automation";
}

/** The header line (with a blank line after it) for this recipient, or "" when none applies. */
export function copyHeaderFor(
  cfg: CopyHeaderConfig | undefined,
  recipientId: number,
  allRecipients: number[],
  title: string,
): string {
  if (!cfg || !cfg.clientName || !Array.isArray(cfg.operatorUserIds)) return "";
  const ops = cfg.operatorUserIds.map(Number);
  if (!ops.includes(Number(recipientId))) return "";
  // Only a copy when somebody else (the client) got the original.
  if (!allRecipients.some((id) => !ops.includes(Number(id)))) return "";
  return `↪ Copy · sent to ${cfg.clientName} · ${title}\n\n`;
}

/** Parse telegram.copyHeader from raw settings; undefined when absent or malformed. */
export function parseCopyHeader(raw: unknown): CopyHeaderConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const ids = Array.isArray(r.operatorUserIds) ? r.operatorUserIds.map(Number).filter((n) => Number.isFinite(n)) : [];
  const name = typeof r.clientName === "string" ? r.clientName.trim() : "";
  if (ids.length === 0 || !name) return undefined;
  return { operatorUserIds: ids, clientName: name };
}

/**
 * Who receives a usage-limit notice.
 *
 * - "skipped-jobs" names the jobs a hold skipped, which are the operator's internal automations
 *   (notify:false ones included), so it goes to the operator ids only. With no operator ids
 *   configured (an operator-only bot, where the operator is the only allowed user) it goes to every
 *   allowed user, as before. Operator ids that are not allowed users are ignored; when none is left,
 *   nobody gets it (the log line still records the skip).
 * - "paused" (the heartbeat's notice) names no job, so every allowed user gets it.
 * - "chat-reply" answers the person whose own message hit the limit, in the chat they wrote from.
 */
export function holdNoticeRecipients(
  kind: "skipped-jobs" | "paused" | "chat-reply",
  allowedUserIds: number[],
  cfg: CopyHeaderConfig | undefined,
  askerChatId?: number,
): number[] {
  if (kind === "chat-reply") return askerChatId === undefined ? [] : [askerChatId];
  if (kind === "paused") return [...allowedUserIds];
  const ops = Array.isArray(cfg?.operatorUserIds) ? cfg!.operatorUserIds.map(Number) : [];
  if (ops.length === 0) return [...allowedUserIds];
  return allowedUserIds.filter((id) => ops.includes(Number(id)));
}

/**
 * Recipients of a broadcast hold notice, or null when this audience was already told about the hold.
 *
 * The heartbeat ("paused") and the job tick ("skipped-jobs") share one `announced` map. When the two
 * notices reach different people (a client bot: everyone vs the operators) each audience has its own
 * key, so for one held scope everyone gets at most one plain notice and the operators get one notice
 * naming the skipped jobs, whichever fires first. When both reach the same people (an operator-only
 * bot) they share the scope's key, so that bot still gets one notice per hold, as before.
 */
export function holdNoticeTargets(
  kind: "skipped-jobs" | "paused",
  hold: { scope: string; until: number },
  announced: Map<string, number>,
  allowedUserIds: number[],
  cfg: CopyHeaderConfig | undefined,
  now: number,
): number[] | null {
  const to = holdNoticeRecipients(kind, allowedUserIds, cfg);
  const ops = holdNoticeRecipients("skipped-jobs", allowedUserIds, cfg);
  const all = holdNoticeRecipients("paused", allowedUserIds, cfg);
  const sameAudience = ops.length === all.length && ops.every((id, i) => id === all[i]);
  const key = sameAudience ? hold.scope : `${hold.scope}#${kind === "skipped-jobs" ? "operators" : "everyone"}`;
  return announceHold(announced, { scope: key, until: hold.until }, now) ? to : null;
}

/**
 * Whether a hold notice also goes to Discord. Discord has no operator list, so the skipped-jobs
 * notice (job names) goes there only on a bot without operator ids (an operator-only bot, or a
 * Discord-only one); on a bot with telegram.copyHeader it stays on Telegram with the operators.
 * The plain "paused" notice names no job and goes to Discord as before.
 */
export function holdNoticeToDiscord(kind: "skipped-jobs" | "paused", cfg: CopyHeaderConfig | undefined): boolean {
  if (kind === "paused") return true;
  return !(Array.isArray(cfg?.operatorUserIds) && cfg!.operatorUserIds.length > 0);
}
