/**
 * Fake pi harness: drives the extension through its public entry exactly like pi
 * does, with a fake fetch and a fake theme. Observations are limited to what pi
 * itself can observe at this seam: recorded HTTP calls and footer status strings
 * (color roles preserved via tagged segments, see fg below). No internals touched.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KimiUsageExtensionDeps } from "../src/kimi-usage.ts";

export type PiHandler = (event: never, ctx: ExtensionContext) => unknown;

export interface RecordedFetch {
  url: string;
  method: string;
  headers: Record<string, string>;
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
}

export interface FakePi {
  /** Pass to the extension factory result: extend(fake.api). */
  api: ExtensionAPI;
  /** The context handed to every handler (same object identity every time). */
  ctx: ExtensionContext;
  fetchCalls: RecordedFetch[];
  /** Every setStatus call in order (including clears with undefined). */
  statuses: (string | undefined)[];
  latestStatus(): string | undefined;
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
  const statuses: (string | undefined)[] = [];
  // "auth" in options distinguishes an explicit `auth: undefined` (resolution
  // fails, like an unconfigured provider) from the option simply not being passed.
  let auth: FakeOptions["auth"] = "auth" in options ? options.auth : { apiKey: "fake-token-1" };
  const responses = [...(options.responses ?? [])];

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
        void key;
        statuses.push(text);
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
    });
    const next = responses.length > 0 ? responses.shift() : new Response("{}", { status: 200 });
    if (next instanceof Error) throw next;
    return next ?? new Response("{}", { status: 200 });
  }

  async function emit(type: string, extra: Record<string, unknown> = {}): Promise<void> {
    const event = { type, ...extra } as never;
    for (const handler of handlers.get(type) ?? []) {
      await Promise.resolve(handler(event, ctx));
    }
    // Handlers fire-and-forget async work; drain microtasks so every fetch call
    // and setStatus has landed by the time emit resolves.
    for (let i = 0; i < 16; i++) await Promise.resolve();
  }

  return {
    api,
    ctx,
    fetchCalls,
    statuses,
    latestStatus: () => statuses[statuses.length - 1],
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
