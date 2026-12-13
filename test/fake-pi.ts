/**
 * Fake pi harness: drives the extension through its public entry exactly like pi
 * does, with a fake fetch, a controllable clock, and a fake theme. Observations
 * are limited to what pi itself can observe at this seam: recorded HTTP calls,
 * footer status calls (key + text + clock stamp; color roles preserved via tagged
 * segments, see fg below). No internals touched.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
}

export interface RecordedStatus {
  key: string;
  text: string | undefined;
  /** Fake-clock reading when setStatus was called.
   */
  at: number;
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
  /** Initial fake-clock value (epoch ms); defaults to CLOCK_START. */
  now?: number;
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
  /** Every setStatus call in order (including clears with undefined). */
  statuses: RecordedStatus[];
  /** Text of the most recent setStatus, if any. */
  latestStatus(): string | undefined;
  /** Just the status texts, in order. */
  statusTexts(): (string | undefined)[];
  setModel(provider: string, id?: string): void;
  setAuth(auth: FakeOptions["auth"]): void;
  /** fetch to inject into createKimiUsageExtension({ fetch }). */
  fetch: NonNullable<KimiUsageExtensionDeps["fetch"]>;
  /** Fire an event; resolves after all handlers and their microtask work settle. */
  emit(type: string, extra?: Record<string, unknown>): Promise<void>;
}

export function makeFakePi(options: FakeOptions = {}): FakePi {
  const handlers = new Map<string, PiHandler[]>();
  const fetchCalls: RecordedFetch[] = [];
  const statuses: RecordedStatus[] = [];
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
      setWidget() {},
      notify() {},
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
    fetchCalls.push({
      url: String(input),
      method: String((init as { method?: string })?.method ?? "GET"),
      headers,
      at: clock.now(),
    });
    const next = responses.length > 0 ? responses.shift() : new Response("{}", { status: 200 });
    if (next instanceof Error) throw next;
    return next ?? new Response("{}", { status: 200 });
  }

  async function emit(type: string, extra: Record<string, unknown> = {}): Promise<void> {
    const event = { type, ...extra } as never;
    // Await whatever promise each handler returns.
    const returned = (handlers.get(type) ?? []).map((handler) =>
      Promise.resolve(handler(event, ctx)),
    );
    await Promise.all(returned);
    // Handlers that fire-and-forget async work (void refresh(ctx)) keep their
    // promises to themselves; drain microtasks so those fetches and setStatus
    // calls have landed by the time emit resolves.
    for (let i = 0; i < 16; i++) await Promise.resolve();
  }

  return {
    api,
    ctx,
    clock,
    fetchCalls,
    statuses,
    latestStatus: () => statuses.at(-1)?.text,
    statusTexts: () => statuses.map((s) => s.text),
    setModel(provider: string, id = "model") {
      model.provider = provider;
      model.id = id;
    },
    setAuth(value: FakeOptions["auth"]) {
      auth = value;
    },
    fetch: fakeFetch as typeof globalThis.fetch,
    emit,
  };
}
