/**
 * The meeting bot's page handling: joining a Google Meet, Microsoft Teams or
 * Jitsi call as a guest, waiting in the lobby, posting the consent line in the
 * meeting chat, watching for "@clipy stop", and reading who is speaking.
 */

import type { CdpConnection } from "./cdpClient.js";

export type MeetingPlatform = "meet" | "teams" | "jitsi";

export type EndReason =
  | "left"
  | "stop_requested"
  | "meeting_ended"
  | "removed"
  | "denied"
  | "lobby_timeout"
  | "guests_blocked"
  | "meet_refused"
  | "not_found"
  | "join_failed"
  | "consent_failed"
  | "alone"
  | "max_length"
  | "recorder_failed"
  | "crashed";

export interface MeetingConfig {
  url: string;
  platform: MeetingPlatform;
  /** The name shown in the meeting, e.g. "Clipy Notetaker (Shubh)". */
  name: string;
  /** Posted in the meeting chat before anything is captured. If it cannot be posted, the bot leaves and records nothing. */
  consent: string;
  maxMs: number;
  lobbyMs: number;
  aloneMs: number;
  /** True when Chrome runs with a profile signed in to Google. */
  signedIn: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Characters Microsoft Teams refuses in a guest name (Join stays disabled) */
export function teamsSafeName(name: string): string {
  return name.replace(/[^\p{L}\p{N}\p{M} \-'._@]/gu, " ").replace(/\s+/g, " ").trim() || "Notes";
}

/**
 * Ctrl-C and SIGTERM for the meeting bot. The first asks the bot to
 * leave: `requested()` turns true (the pre-join screen, the lobby and the
 * recording all poll it) and the caller leaves the call and cleans up. A later
 * signal is never swallowed: `force` runs, which quits at once.
 */
export function leaveSignals(handlers: {
  leave(signal: NodeJS.Signals): void;
  force(signal: NodeJS.Signals): void;
}): { requested(): boolean; handle(signal: NodeJS.Signals): void } {
  let requested = false;
  return {
    requested: () => requested,
    handle(signal) {
      if (requested) {
        handlers.force(signal);
        return;
      }
      requested = true;
      handlers.leave(signal);
    },
  };
}

/** The shell's exit code for a process ended by `signal`. */
export function signalExitCode(signal: NodeJS.Signals): number {
  return signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : signal === "SIGHUP" ? 129 : 1;
}

/** True when a chat line asks the bot to leave: "@clipy stop" or "@clipy leave". */
export function isStopCommand(text: string): boolean {
  return /(?:^|[^\w@])@clipy\b[\s,:]*(stop|leave)\b/i.test(text);
}

export function pageOp(a: any): any {
  const page = globalThis as any;
  const document = page.document, location = page.location, getComputedStyle = page.getComputedStyle, getSelection = page.getSelection;
  const shown = (el: any): boolean => {
    if (!el) return false;
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const all = (css: string, root: any = document) => Array.from(root.querySelectorAll(css)) as any[];
  const words = (el: any) => `${el.getAttribute("aria-label") ?? ""} ${(el.textContent ?? "").replace(/\s+/g, " ").trim()}`.trim();
  const ACTIONABLE = 'button,[role="button"],a,[role="radio"],[role="switch"],[role="checkbox"],[role="menuitem"],input,textarea,[contenteditable="true"]';
  const find = (spec: { css?: string; text?: string; within?: string; disabled?: boolean }, visible = true): any => {
    const roots = spec.within ? all(spec.within).filter(shown) : [document];
    for (const root of roots) {
      for (const el of all(spec.css ?? ACTIONABLE, root)) {
        if (visible && !shown(el)) continue;
        const off = el.disabled === true || el.getAttribute("aria-disabled") === "true";
        if (off !== (spec.disabled === true)) continue;
        if (spec.text && !new RegExp(spec.text, "i").test(words(el))) continue;
        return el;
      }
    }
    return null;
  };
  const present = (css: string) => document.querySelector(css) !== null;
  const body = () => (document.body?.innerText ?? "").slice(0, 30_000);
  const said = (pattern: string) => new RegExp(pattern, "i").test(body());
  const unique = (list: string[]) => [...new Set(list.map((name) => name.replace(/\s+/g, " ").trim()).filter(Boolean))];
  const self = String(a.self ?? "").toLowerCase();
  const notSelf = (name: string) => name && !name.toLowerCase().includes(self) && !/^(you|me)$/i.test(name) && !/\(you\)$/i.test(name);

  const MEET_SPEAKING = '.Oaajhc,.HX2H7,.wEsLMd,.OgVli,[data-audio-level]:not([data-audio-level="0"])';
  const meetName = (tile: any) => tile.getAttribute("data-self-name") ?? tile.querySelector("[data-self-name]")?.getAttribute("data-self-name")
    ?? tile.querySelector("span.notranslate")?.textContent?.trim() ?? "";
  const teamsName = (el: any) => (el.closest("[data-stream-type][data-tid]")?.getAttribute("data-tid")
    ?? el.closest('[data-tid*="participant"]')?.getAttribute("aria-label") ?? "").trim();

  switch (a.op) {
    case "url": return location.href;
    case "account": {
      const label = document.querySelector('a[aria-label^="Google Account:" i], [aria-label^="Google Account:" i]')?.getAttribute("aria-label") ?? "";
      const name = /^Google Account:\s*([^\n(]+)/i.exec(label)?.[1]?.trim();
      return name || (said("signed in as|joining as") ? "a signed-in account" : null);
    }
    case "point": {
      const el = find(a.spec);
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const box = el.getBoundingClientRect();
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2), label: words(el).slice(0, 80) };
    }
    case "click": {
      const el = find(a.spec, false);
      if (!el) return false;
      el.click();
      return true;
    }
    case "focus": {
      const el = find(a.spec);
      if (!el) return false;
      el.focus();
      if (typeof el.select === "function") el.select();
      else {
        const range = document.createRange();
        range.selectNodeContents(el);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
      }
      return true;
    }
    case "value": {
      const el = find(a.spec);
      return el ? (el.value ?? el.textContent ?? "") : null;
    }
    case "probe": {
      if (a.platform === "jitsi") {
        const tiles = all('[id^="participant_"]').filter((tile) => /^participant_[^_]+$/.test(tile.id));
        return {
          inMeeting: present('[aria-label="Leave the meeting"]') && !present('#premeeting-name-input, .premeeting-screen, [class*="premeeting"]'),
          lobby: said("asking to join|knocking|waiting for (the|a) moderator|wait until the host|lobby"),
          denied: said("request to join (was|has been) (denied|rejected)|denied your request|declined"),
          removed: said("removed (you )?from the (meeting|conference)|you have been kicked|kicked out"),
          ended: said("the meeting (has )?ended|meeting ended|you have left|conference has ended"),
          blocked: said("password required|this conference requires a password"),
          others: tiles.length,
          names: unique(tiles.map((tile) => tile.querySelector('.displayname, [id$="_name"]')?.textContent ?? "")),
        };
      }
      if (a.platform === "meet") {
        const tiles = all("[data-participant-id]");
        const ids = new Set(tiles.map((tile) => tile.getAttribute("data-participant-id")));
        const names = unique(tiles.map(meetName)).filter(notSelf);
        const badge = all('button[aria-label^="People" i], button[aria-label*="participants" i]').map(words).join(" ").match(/\b(\d{1,4})\b/);
        const total = Math.max(ids.size, badge ? Number(badge[1]) : 0);
        return {
          inMeeting: present('button[aria-label*="Leave call" i], button[aria-label*="leave the call" i], button[jsname="CQylAd"]'),
          lobby: said("asking to be let in|lets you in|let you in|waiting for the host|someone in the call"),
          knockExpired: said("no one responded to your request"),
          denied: said("denied your request|weren.t allowed to join|not allowed to join|your request to join was denied"),
          removed: said("removed you from the (meeting|call)|you.ve been removed|you have been removed"),
          ended: said("you left the meeting|you.ve left the (call|meeting)|the call (has )?ended|meeting (has )?ended|call ended"),
          blocked: said("can.t join this video call|can.t join this call|cannot join this call|not allowed to join this video call"),
          notFound: said("check your meeting code|meeting not found|invalid video call name|this meeting link is not valid"),
          home: !/^\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(location.pathname)
            || present('input[aria-label*="code or nickname" i], input[placeholder*="code or nickname" i], input[aria-label*="code or link" i]'),
          others: total > 0 ? Math.max(0, total - 1) : names.length || null,
          names,
        };
      }
      const host = location.hostname;
      const roster = all('#roster-button, button[data-tid="roster-button"], button[aria-label^="People" i]').map(words).join(" ").match(/\b(\d{1,4})\b/);
      const streams = all("[data-stream-type][data-tid]");
      const names = unique(streams.map((el) => el.getAttribute("data-tid") ?? "")).filter(notSelf);
      return {
        inMeeting: present('#hangup-button, button[data-tid="hangup-main-btn"], button[data-tid="call-hangup"], button[aria-label="Leave"], button[aria-label^="Leave (" i]'),
        lobby: said("let you in shortly|waiting for someone to let you in|you.re in the lobby|know you.re waiting|wait for someone to admit you|request to join has been sent"),
        denied: said("you were denied|denied (entry|access)|request denied|admission denied"),
        removed: said("you.ve been removed|you have been removed|removed from this meeting"),
        ended: said("the meeting has ended|meeting ended|call ended|you left the meeting|you.ve left the meeting"),
        blocked: /^login\.(microsoftonline|live)\.com$/.test(host) || said("sign in to join this meeting|only people with .* can join|anonymous users can.t join|need to sign in"),
        notFound: said("meeting not found|this meeting link isn.t valid|we couldn.t find the meeting"),
        others: roster ? Math.max(0, Number(roster[1]) - 1) : names.length || null,
        names,
      };
    }
    case "chat": {
      if (a.platform === "jitsi") {
        return all(".chatmessage").map((el, i) => {
          const from = (el.querySelector(".display-name")?.textContent ?? "").trim();
          const text = (el.querySelector(".usermessage")?.textContent ?? "").replace(/^.*?says:\s*/s, "").replace(/\s*\d{1,2}:\d{2}\s*$/, "").trim();
          return { key: `${i}|${from}|${text}`, from, text };
        });
      }
      if (a.platform === "meet") {
        return all("[data-message-id]").map((node) => {
          const text = (node.querySelector('[jsname="dTKtvb"], [data-message-text]') ?? node).textContent?.replace(/\s+/g, " ").trim() ?? "";
          let from = "";
          for (let cur: any = node, i = 0; cur && i < 6 && !from; cur = cur.parentElement, i++) {
            from = cur.getAttribute("data-sender-name") ?? (cur === node ? "" : cur.querySelector(".poVWob, .YTbUzc, [data-sender-name]")?.textContent ?? "");
          }
          return { key: `id:${node.getAttribute("data-message-id")}`, from: from.trim(), text };
        });
      }
      return all('[data-tid="chat-pane-message"], div[data-mid]').map((node, i) => {
        const text = (node.querySelector('[data-tid="messageBodyContent"], [id^="content-"]')?.textContent ?? "").replace(/\s+/g, " ").trim();
        let from = node.querySelector('[data-tid="message-author-name"]')?.textContent ?? "";
        for (let cur = node.parentElement, j = 0; cur && j < 4 && !from; cur = cur.parentElement, j++) from = cur.querySelector('[data-tid="message-author-name"]')?.textContent ?? "";
        return { key: node.getAttribute("data-mid") ?? `${i}|${from}|${text}`, from: from.trim(), text };
      });
    }
    case "speaker": {
      if (a.platform === "jitsi") {
        const el = document.querySelector('[class*="activeSpeaker"], .active-speaker, .dominant-speaker');
        const named = el?.querySelector('.displayname, [class*="displayName"], .videocontainer__name, span[id$="_name"]')?.textContent
          ?? el?.closest('[id^="participant_"]')?.querySelector('[id$="_name"], .displayname')?.textContent;
        return named?.trim() || null;
      }
      if (a.platform === "meet") {
        const tile = all("[data-participant-id]").find((t) => t.matches(MEET_SPEAKING) || t.querySelector(MEET_SPEAKING));
        const name = tile ? meetName(tile) : "";
        return notSelf(name) ? name : null;
      }
      const outline = all('[data-tid="voice-level-stream-outline"]').find((el) =>
        /speaking|vdi-frame-occlusion|active/i.test(el.className.toString()) || el.getAttribute("data-is-speaking") === "true");
      const name = outline ? teamsName(outline) : "";
      return notSelf(name) ? name : null;
    }
    default: return null;
  }
}


type Probe = {
  inMeeting: boolean;
  lobby: boolean;
  /** Meet's home page: the link led to no meeting (or one that ended). */
  home?: boolean;
  knockExpired?: boolean;
  denied: boolean;
  removed: boolean;
  ended: boolean;
  blocked: boolean;
  notFound?: boolean;
  /** Null when the page shows no count: the alone rule then never fires. */
  others: number | null;
  names: string[];
};
type Spec = { css?: string; text?: string; within?: string; disabled?: boolean };

/** One call page, driven through the DevTools protocol with real (trusted) mouse and key events. */
export class CallPage {
  constructor(
    private conn: CdpConnection,
    private sessionId: string,
    readonly platform: MeetingPlatform,
    readonly self: string,
  ) {}

  /** Attaches to the browser's first page target. */
  static async attach(conn: CdpConnection, platform: MeetingPlatform, self: string): Promise<CallPage> {
    const { targetInfos } = await conn.send<{ targetInfos: Array<{ targetId: string; type: string }> }>("Target.getTargets");
    let target = targetInfos.find((t) => t.type === "page");
    if (!target) {
      const created = await conn.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      target = { targetId: created.targetId, type: "page" };
    }
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    const page = new CallPage(conn, sessionId, platform, self);
    await page.send("Page.enable");
    return page;
  }

  send<T extends Record<string, unknown> = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.conn.send<T>(method, params, this.sessionId);
  }

  async op(a: Record<string, unknown>): Promise<any> {
    const args = { platform: this.platform, self: this.self, ...a };
    const result = await this.send<{ result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
      "Runtime.evaluate",
      { expression: `(${pageOp.toString()})(${JSON.stringify(args)})`, returnByValue: true },
    );
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "page error");
    return result.result?.value;
  }

  probe(): Promise<Probe> { return this.op({ op: "probe" }); }
  exists(spec: Spec): Promise<boolean> { return this.op({ op: "point", spec }).then(Boolean); }
  speaker(): Promise<string | null> { return this.op({ op: "speaker" }); }

  async click(spec: Spec): Promise<boolean> {
    const point = await this.op({ op: "point", spec });
    if (!point) return false;
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
    }
    return true;
  }

  async type(spec: Spec, text: string): Promise<boolean> {
    if (!(await this.op({ op: "focus", spec }))) return false;
    await this.send("Input.insertText", { text });
    return true;
  }

  async enter(): Promise<void> {
    for (const type of ["keyDown", "keyUp"]) {
      await this.send("Input.dispatchKeyEvent", {
        type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}),
      });
    }
  }

  async goto(url: string): Promise<void> { await this.send("Page.navigate", { url }); }

  /** The page as the bot sees it, as PNG bytes; null when the browser is gone. */
  async screenshot(): Promise<Buffer | null> {
    const shot = await this.send<{ data?: string }>("Page.captureScreenshot", { format: "png" }).catch(() => null);
    return shot?.data ? Buffer.from(shot.data, "base64") : null;
  }
}

interface Adapter {
  url(link: string, signedIn: boolean): string;
  /**
   * Fills the pre-join screen and asks to join; the lobby wait is the caller's.
   * Returns "left" as soon as `cancelled()` is true, and checks it again right
   * before typing the name and before asking to join, so a Ctrl-C never sends
   * a join request.
   */
  prejoin(page: CallPage, name: string, until: number, emit: Emit, cancelled: () => boolean): Promise<void | EndReason>;
  /** Clicks through notices that sit over a call just joined. */
  settle(page: CallPage): Promise<void>;
  chatToggle: Spec;
  composer: Spec;
  leave: Spec;
}

export type Emit = (type: string, data?: Record<string, unknown>) => void;

const KEEP_MUTED: Spec[] = [
  { text: "^turn off microphone|^mute (mic|microphone)" },
  { text: "^turn off camera|^turn camera off|^turn off video|^turn video off" },
];

export const ADAPTERS: Record<MeetingPlatform, Adapter> = {
  jitsi: {
    url: (link) => `${link.split("#")[0]}#config.startWithAudioMuted=true&config.startWithVideoMuted=true&config.disableDeepLinking=true`,
    async prejoin(page, name, until, _emit, cancelled) {
      while (Date.now() < until && !(await page.exists({ css: "#premeeting-name-input" }))) {
        if (cancelled()) return "left";
        if ((await page.probe()).inMeeting) return;
        await sleep(500);
      }
      if (cancelled()) return "left";
      if (!(await page.type({ css: "#premeeting-name-input" }, name))) return "join_failed";
      await sleep(300);
      if (cancelled()) return "left";
      if (!(await page.click({ css: '[aria-label="Join meeting"]' }))) await page.enter();
    },
    async settle() {},
    chatToggle: { css: '[aria-label="Open chat"]' },
    composer: { css: "#chat-input-messagebox" },
    leave: { css: '[aria-label="Leave the meeting"]' },
  },
  meet: {
    url: (link, signedIn) => {
      const url = new URL(link);
      if (!url.searchParams.has("hl")) url.searchParams.set("hl", "en");
      if (signedIn && !url.searchParams.has("authuser")) url.searchParams.set("authuser", "0");
      return url.toString();
    },
    async prejoin(page, name, until, emit, cancelled) {
      const nameField: Spec = { css: 'input[type="text"][aria-label="Your name"], input[type="text"][placeholder="Your name"], input[type="text"][aria-label*="your name" i]' };
      const join: Spec = { css: "button", text: "^(ask to join|join now|switch here)\\b" };
      let signedIn = false;
      while (Date.now() < until) {
        if (cancelled()) return "left";
        const probe = await page.probe();
        if (probe.notFound || probe.home) return "not_found";
        if (probe.blocked) return "meet_refused";
        if (await page.exists(nameField)) break;
        const account: string | null = await page.op({ op: "account" });
        if (account && (await page.exists(join))) {
          signedIn = true;
          emit("signed_in", { as: account });
          break;
        }
        await sleep(1_000);
      }
      if (cancelled()) return "left";
      if (!signedIn && !(await page.type(nameField, name))) return "join_failed";
      for (const toggle of KEEP_MUTED) await page.click(toggle);
      await sleep(500);
      if (cancelled()) return "left";
      if (!(await page.click(join))) await page.enter();
    },
    async settle(page) {
      await page.click({ within: '[role="dialog"],[role="alertdialog"]', css: "button", text: "^join now\\b" });
      for (let i = 0; i < 3; i++) if (!(await page.click({ within: '[role="dialog"],[role="alertdialog"]', css: "button", text: "^(got it|dismiss|close|ok)\\b" }))) break;
    },
    chatToggle: { css: 'button[data-panel-id="2"], button[aria-label*="chat" i]' },
    composer: { css: 'textarea, [contenteditable="true"][role="textbox"]' },
    leave: { css: 'button[aria-label*="Leave call" i]' },
  },
  teams: {
    url: (link) => link,
    async prejoin(page, name, until, _emit, cancelled) {
      const nameField: Spec = { css: 'input[data-tid="prejoin-display-name-input"], input[placeholder*="name" i]' };
      while (Date.now() < until) {
        if (cancelled()) return "left";
        const probe = await page.probe();
        if (probe.blocked) return "guests_blocked";
        if (probe.notFound) return "not_found";
        await page.click({ css: "button,a", text: "^continue on this browser$|join on the web instead" });
        await page.click({ css: "button", text: "continue without audio or video" });
        if (await page.exists(nameField)) break;
        await sleep(1_000);
      }
      if (cancelled()) return "left";
      if (!(await page.type(nameField, teamsSafeName(name)))) return "join_failed";
      await page.click({ text: "^computer audio" });
      for (const toggle of [...KEEP_MUTED, { css: '[data-tid="toggle-video"][aria-checked="true"]' }, { css: '[data-tid="toggle-mute"][aria-checked="true"]' }]) await page.click(toggle);
      await sleep(500);
      const join: Spec = { css: "button", text: "^join now\\b" };
      for (let i = 0; i < 10 && !(await page.exists(join)); i++) {
        if (cancelled()) return "left";
        await sleep(1_000);
      }
      if (cancelled()) return "left";
      if (!(await page.click(join))) return "join_failed";
    },
    async settle(page) {
      for (let i = 0; i < 3; i++) if (!(await page.click({ within: '[role="dialog"],[role="alertdialog"]', css: "button", text: "^(got it|dismiss|close|ok)\\b" }))) break;
    },
    chatToggle: { css: '#chat-button, button[data-tid="chat-button"], button[aria-label^="chat" i]' },
    composer: { css: '[data-tid="ckeditor"] [contenteditable="true"], [data-tid="ckeditor"][contenteditable="true"], div[contenteditable="true"][role="textbox"]' },
    leave: { css: '#hangup-button, button[data-tid="hangup-main-btn"], button[data-tid="call-hangup"]' },
  },
};


type ChatLine = { key: string; from: string; text: string };

async function readChat(page: CallPage): Promise<ChatLine[] | null> {
  const lines = await page.op({ op: "chat" }).catch(() => null);
  return Array.isArray(lines) ? (lines as ChatLine[]) : null;
}

const flatText = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Posts one line in the meeting chat. True only once the line is seen as a new
 * message in the chat list: an emptied or vanished composer proves nothing, and
 * the consent gate must fail closed, so anything unreadable counts as not sent.
 */
/** The chat lines present before the consent notice was first posted. */
export interface ChatSnapshot {
  keys: Set<string>;
  taken: boolean;
}

export async function sendChat(
  page: CallPage,
  adapter: Adapter,
  text: string,
  timeoutMs = 5_000,
  /** Filled once, on the first attempt that can read the chat, with the keys of every line already in it. */
  history?: ChatSnapshot,
): Promise<boolean> {
  if (!(await page.exists(adapter.composer))) {
    if (!(await page.op({ op: "click", spec: adapter.chatToggle }))) await page.click(adapter.chatToggle);
    for (let i = 0; i < 20 && !(await page.exists(adapter.composer)); i++) await sleep(250);
    if (!(await page.exists(adapter.composer))) return false;
  }
  const before = await readChat(page);
  if (!before) return false;
  const known = new Set(before.map((line) => line.key));
  // Only the first readable attempt records history: a line that arrives
  // between a notice that timed out and its retry is a command, not history.
  if (history && !history.taken) {
    for (const key of known) history.keys.add(key);
    history.taken = true;
  }
  if (!(await page.type(adapter.composer, text))) return false;
  await sleep(150);
  await page.enter();
  const wanted = flatText(text).slice(0, 60);
  for (const until = Date.now() + timeoutMs; Date.now() < until; ) {
    await sleep(250);
    const lines = await readChat(page);
    if (lines?.some((line) => !known.has(line.key) && flatText(line.text).includes(wanted))) return true;
  }
  return false;
}

export interface Capture {
  stop(): Promise<void>;
  /** Why recording stopped on its own while the meeting went on (the encoder died), or null while it runs. */
  failed?(): string | null;
}

/** What the session needs from the outside world, so the order of its steps can be checked without a browser. */
export interface SessionParts {
  config: MeetingConfig;
  emit: Emit;
  page: CallPage;
  adapter: Adapter;
  /** Starts recording; called only once the consent line is in the meeting chat. */
  startCapture(): Promise<Capture>;
  /** True once the person running the bot asked it to leave (Ctrl-C). */
  leaveRequested(): boolean;
  now?: () => number;
  pause?: (ms: number) => Promise<void>;
}

/** Joins, posts the consent line, then records until the meeting ends for one of the EndReasons. */
export async function runSession(parts: SessionParts): Promise<EndReason> {
  const { config, emit, page, adapter } = parts;
  const now = parts.now ?? Date.now;
  const pause = parts.pause ?? sleep;
  if (parts.leaveRequested()) return "left";
  emit("phase", { phase: "joining" });
  await page.goto(adapter.url(config.url, config.signedIn));
  const lobbyUntil = now() + config.lobbyMs;
  const refused = await adapter.prejoin(page, config.name, Date.now() + 90_000, emit, parts.leaveRequested);
  if (refused) return refused;
  let knocks = 1;
  let lobbyShown = false;
  for (;;) {
    if (parts.leaveRequested()) return "left";
    const probe = await page.probe();
    if (probe.inMeeting) break;
    if (probe.denied) return "denied";
    if (probe.notFound || probe.home) return "not_found";
    if (probe.blocked) return config.platform === "meet" ? "meet_refused" : "guests_blocked";
    if (probe.knockExpired && knocks < 5 && (await page.click({ css: "button", text: "ask to join again|ask to join" }))) knocks += 1;
    if (!lobbyShown && probe.lobby) {
      lobbyShown = true;
      emit("phase", { phase: "lobby" });
    }
    if (parts.leaveRequested()) return "left";
    if (now() > lobbyUntil) return "lobby_timeout";
    await pause(1_000);
  }
  const joinedAt = now();
  await adapter.settle(page);
  emit("phase", { phase: "in_meeting" });

  // Lines already in the chat before the notice is posted are history, not
  // commands. Everything after it is read as a possible command, including a
  // "@clipy stop" sent while the notice is being confirmed or capture starts.
  const history: ChatSnapshot = { keys: new Set<string>(), taken: false };
  let consented = false;
  for (let attempt = 0; attempt < 4 && !consented; attempt++) {
    if (parts.leaveRequested()) return "left";
    consented = await sendChat(page, adapter, config.consent, undefined, history).catch(() => false);
    if (!consented) await pause(3_000);
  }
  if (!consented) return "consent_failed";
  emit("consent", { text: config.consent });
  // A cancel that arrived while the notice was being confirmed must not start a recording.
  if (parts.leaveRequested()) return "left";
  const capture = await parts.startCapture();
  emit("phase", { phase: "recording" });

  const sent = new Set<string>([config.consent]);
  const flat = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  const selfNames = [config.name, teamsSafeName(config.name)].map(flat);
  const mine = (from: string) => !from || /^you$/i.test(from.trim()) || selfNames.some((name) => flat(from).includes(name));
  /** A platform may show our own line under another sender label, trimmed or with its time: never read it as a command. */
  const ours = (text: string) => [...sent].some((line) => flat(text) === flat(line) || flat(text).includes(flat(line).slice(0, 60)));
  const seen = new Set<string>();
  let lastOthers: number | null = -1;
  let lastNames = "";
  let aloneSince: number | null = null;
  let reason: EndReason | null = null;
  try {
    while (!reason) {
      const probe = await page.probe();
      if (!probe.inMeeting) {
        await pause(5_000);
        const again = await page.probe();
        if (!again.inMeeting) reason = again.removed ? "removed" : "meeting_ended";
      }
      if (reason) break;
      const recorderError = capture.failed?.() ?? null;
      if (recorderError) {
        emit("recorder_failed", { error: recorderError });
        reason = "recorder_failed";
        break;
      }
      const names = probe.names.join("|");
      if (probe.others !== lastOthers || names !== lastNames) {
        lastOthers = probe.others;
        lastNames = names;
        if (probe.others !== null) emit("participants", { others: probe.others, names: probe.names });
      }
      aloneSince = probe.others === null || probe.others > 0 ? null : aloneSince ?? now();
      if (aloneSince !== null && now() - aloneSince > config.aloneMs) reason = "alone";
      if (now() - joinedAt > config.maxMs) reason = "max_length";

      const lines: Array<{ key: string; from: string; text: string }> = await page.op({ op: "chat" }).catch(() => []);
      for (const line of lines) {
        if (!line.text || seen.has(line.key)) continue;
        seen.add(line.key);
        if (history.keys.has(line.key) || mine(line.from) || ours(line.text)) continue;
        if (isStopCommand(line.text)) {
          emit("chat", { from: line.from, stop: true });
          reason = "stop_requested";
          break;
        }
      }
      if (!reason && parts.leaveRequested()) reason = "left";
      if (!reason) await pause(1_000);
    }
  } finally {
    await capture.stop();
  }
  // Recording has already stopped: someone who opted out is never recorded
  // while the farewell is confirmed, and an unconfirmed farewell changes nothing.
  if (reason === "stop_requested") {
    await sendChat(page, adapter, "OK, leaving now. The recording has stopped.").catch(() => false);
  }
  return reason;
}

/** Leaves the call if it can; never throws. */
export async function leaveCall(page: CallPage, adapter: Adapter): Promise<void> {
  await page.click(adapter.leave).catch(() => false);
}
