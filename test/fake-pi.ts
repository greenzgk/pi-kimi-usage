/**
 * Fake pi harness: drives the extension through its public entry exactly like pi
 * does, with a fake fetch, a controllable clock, and a fake theme. Observations
 * are limited to what pi itself can observe at this seam: recorded HTTP calls,
 * footer status calls (key + text + clock stamp; color roles preserved via tagged
 * segments, see fg below). No internals touched.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { KimiUsageExtensionDeps } from "../src/kimi-usage.ts";

/** Fixed, controllable clock origin so timing assertions are deterministic. */
export const CLOCK_START = Date.UTC(2026, 11, 13, 0, 0, 0);

// The extension only exercises api.on(...); pi types "on" as a large overload
// union over the event map, so a structural object cannot satisfy even a
// Pick<ExtensionAPI,"on"> without lying about the handler union anyway. One
// boundary cast it is.
type PiHandler = (event: never, ctx: ExtensionContext) => unknown;

export interface RecordedFetch {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** Fake-clock reading when the call was made (timing assertions). */
  at: number;
  /**
   * The AbortSignal the extension passed, if any. After an abandonment the
   * test can assert signal.aborted to see the abandon actually reach fetch.
   */
  signal: AbortSignal | undefined;
}

export interface RecordedStatus {
  key: string;
  text: string | undefined;
  /** Fake-clock reading when setStatus was called.
   */
  at: number;
}

/**
 * One ctx.ui.setWidget call, mirroring the real signature
 * setWidget(key, content: string[] | undefined, options?: { placement }) —
 * real API: pi dist/core/extensions/types.d.ts (ExtensionUIContext.setWidget).
 * lines === undefined is a clear (content undefined); the component-factory
 * overload is not exercised by the extension.
 */
export interface RecordedWidget {
  key: string;
  lines: string[] | undefined;
  /** The real API defaults an omitted placement to "aboveEditor". */
  placement: "aboveEditor" | "belowEditor";
  at: number;
}

/** One ctx.ui.notify call; the fake records notifications too (#8 leak sweep). */
export interface RecordedNotification {
  message: string;
  level: string;
  at: number;
}

/** A pi.registerCommand registration as the real API captures it
 * (RegisteredCommand minus name/sourceInfo). */
export interface RecordedCommand {
  name: string;
  description?: string;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

export interface FakeOptions {
  provider?: string;
  modelId?: string;
  hasUI?: boolean;
  /** Provider auth exactly as ctx.modelRegistry.getProviderAuth resolves it. */
  auth?: { apiKey?: string; headers?: Record<string, string>; baseUrl?: string } | undefined;
  /**
   * Responses for successive fetch calls; defaults to an endless queue of `Response`
   * instances. An `Error` value makes that fetch call reject.
   */
  responses?: (Response | Error)[];
  /**
   * When true, every fake fetch call returns a pending promise recorded in
   * `fetchDeferreds`; the test resolves/rejects it manually. For in-flight
   * behavior: single-flight and the 15s read timeout.
   */
  controlled?: boolean;
  /** Initial fake-clock value (epoch ms); defaults to CLOCK_START. */
  now?: number;
}

/** A fetch call whose completion the test controls (see FakeOptions.controlled). */
export interface ControlledFetch {
  resolve(response: Response): void;
  reject(error: Error): void;
}

export interface FakeClock {
  /** Injectable into createKimiUsageExtension({ now }). */
  now(): number;
  set(ms: number): void;
  advance(ms: number): void;
}

export interface FakePi {
  /** Pass to the extension factory result: extend(fake.api). */
  api: ExtensionAPI;
  /** The context handed to every handler (same object identity every time). */
  ctx: ExtensionContext;
  clock: FakeClock;
  fetchCalls: RecordedFetch[];
  /**
   * One entry per fake fetch call, in call order, when FakeOptions.controlled:
   * the test settles each read by resolving/rejecting its entry.
   */
  fetchDeferreds: ControlledFetch[];
  /** Every setStatus call in order (including clears with undefined). */
  statuses: RecordedStatus[];
  /** Text of the most recent setStatus, if any. */
  latestStatus(): string | undefined;
  /** Just the status texts, in order. */
  statusTexts(): (string | undefined)[];
  /** Every setWidget call in order (clears included, lines undefined). */
  widgets: RecordedWidget[];
  /** The most recent setWidget call, if any. */
  latestWidget(): RecordedWidget | undefined;
  /** Every notify call in order (#8: leak sweeps cover this channel too). */
  notifications: RecordedNotification[];
  /** Commands registered via pi.registerCommand, keyed by name. */
  commands: Map<string, RecordedCommand>;
  /** Invoke a registered command exactly like pi does (args default ""). */
  invokeCommand(name: string, args?: string): Promise<void>;
  setModel(provider: string, id?: string): void;
  setAuth(auth: FakeOptions["auth"]): void;
  /** fetch to inject into createKimiUsageExtension({ fetch }). */
  fetch: NonNullable<KimiUsageExtensionDeps["fetch"]>;
  /**
   * Fire an event and drain microtasks (settle), mirroring how much of a
   * fire-and-forget handler pi's own loop would process. Settled fetches are
   * complete when emit resolves; controlled fetches have merely reached fetch.
   */
  emit(type: string, extra?: Record<string, unknown>): Promise<void>;
  /**
   * Drain pending microtasks without awaiting an emit. Needed by tests that
   * deliberately leave an emit pending (a read in flight on a controlled fetch)
   * and still want the fetch calls to have landed before asserting.
   */
  settle(): Promise<void>;
}

export function makeFakePi(options: FakeOptions = {}): FakePi {
  const handlers = new Map<string, PiHandler[]>();
  const fetchCalls: RecordedFetch[] = [];
  const fetchDeferreds: ControlledFetch[] = [];
  const statuses: RecordedStatus[] = [];
  const widgets: RecordedWidget[] = [];
  const notifications: RecordedNotification[] = [];
  const commands = new Map<string, RecordedCommand>();
  // "auth" in options distinguishes an explicit `auth: undefined` (resolution
  // fails, like an unconfigured provider) from the option simply not being passed.
  let auth: FakeOptions["auth"] = "auth" in options ? options.auth : { apiKey: "fake-token-1" };
  const responses = [...(options.responses ?? [])];

  let clockValue = options.now ?? CLOCK_START;
  const clock: FakeClock = {
    now: () => clockValue,
    set(ms: number) {
      clockValue = ms;
    },
    advance(ms: number) {
      clockValue += ms;
    },
  };

  const model = {
    provider: options.provider ?? "kimi-coding",
    id: options.modelId ?? "kimi-code-model",
  };

  const api = {
    on(event: string, handler: PiHandler): void {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, options: Omit<RecordedCommand, "name">): void {
      commands.set(name, { name, ...options });
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    get hasUI() {
      return options.hasUI ?? true;
    },
    mode: "tui",
    model,
    modelRegistry: {
      async getProviderAuth(_id: string) {
        return auth === undefined ? undefined : { auth };
      },
    },
    ui: {
      setStatus(key: string, text: string | undefined) {
        statuses.push({ key, text, at: clock.now() });
      },
      setWidget(
        key: string,
        content: string[] | undefined,
        options?: { placement?: "aboveEditor" | "belowEditor" },
      ) {
        widgets.push({
          key,
          lines: Array.isArray(content) ? [...content] : undefined,
          placement: options?.placement ?? "aboveEditor",
          at: clock.now(),
        });
      },
      notify(message: string, level = "info") {
        notifications.push({ message, level, at: clock.now() });
      },
      theme: {
        // Tag colored segments so tests can assert color roles inside the exact
        // status string pi would render, e.g. <<dim:[>>.
        fg: (role: string, text: string) => `<<${role}:${text}>>`,
      },
    },
  } as unknown as ExtensionContext;

  async function fakeFetch(input: unknown, init?: unknown): Promise<Response> {
    const headers: Record<string, string> = {};
    const raw = ((init as { headers?: Record<string, unknown> })?.headers ?? {}) as Record<
      string,
      unknown
    >;
    for (const [k, v] of Object.entries(raw)) headers[k.toLowerCase()] = String(v);
    const signal = (init as { signal?: AbortSignal })?.signal;
    fetchCalls.push({
      url: String(input),
      method: String((init as { method?: string })?.method ?? "GET"),
      headers,
      at: clock.now(),
      signal,
    });
    if (options.controlled) {
      let settled = false;
      let resolveCall: (response: Response) => void = () => {};
      let rejectCall: (error: Error) => void = () => {};
      const pending = new Promise<Response>((resolve, reject) => {
        resolveCall = (response) => {
          if (!settled) {
            settled = true;
            resolve(response);
          }
        };
        rejectCall = (error) => {
          if (!settled) {
            settled = true;
            reject(error);
          }
        };
      });
      // Like real fetch: aborting the signal rejects the pending call.
      signal?.addEventListener("abort", () => {
        rejectCall(new Error("AbortError: signal aborted"));
      });
      fetchDeferreds.push({ resolve: resolveCall, reject: rejectCall });

      return pending;
    }

    const next = responses.length > 0 ? responses.shift() : new Response("{}", { status: 200 });
    if (next instanceof Error) throw next;

    return next ?? new Response("{}", { status: 200 });
  }

  async function emit(type: string, extra: Record<string, unknown> = {}): Promise<void> {
    const event = { type, ...extra } as never;
    // Real pi awaits the handler's return; our handlers are fire-and-forget
    // and return undefined, so emulate pi's microtask processing with a drain:
    // awaiting emit means the triggered read has run as far as its awaits allow
    // (settled fetch: fully done; controlled fetch: reached fetch).
    const returned = (handlers.get(type) ?? []).map((handler) =>
      Promise.resolve(handler(event, ctx)),
    );
    await Promise.all(returned);
    await settle();
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 16; i++) await Promise.resolve();
  }

  /** Command handlers are async and pi awaits them; drain like emit does. */
  async function invokeCommand(name: string, args = ""): Promise<void> {
    const command = commands.get(name);
    if (command === undefined) throw new Error(`command not registered: ${name}`);
    // Same boundary cast as the event handlers: the fake ctx carries no command
    // surface, but the registered handler is typed like the real one.
    await Promise.resolve(command.handler(args, ctx as unknown as ExtensionCommandContext));
    await settle();
  }

  return {
    api,
    ctx,
    clock,
    fetchCalls,
    fetchDeferreds,
    statuses,
    latestStatus: () => statuses.at(-1)?.text,
    statusTexts: () => statuses.map((s) => s.text),
    widgets,
    latestWidget: () => widgets.at(-1),
    notifications,
    commands,
    invokeCommand,
    setModel(provider: string, id = "model") {
      model.provider = provider;
      model.id = id;
    },
    setAuth(value: FakeOptions["auth"]) {
      auth = value;
    },
    fetch: fakeFetch as typeof globalThis.fetch,
    emit,
    settle,
  };
}
