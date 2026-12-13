/**
 * #8 headless safety: pi sets ctx.hasUI=false only where there is NO UI
 * channel at all - print (-p) and --mode json. (RPC mode has hasUI=true:
 * setStatus/setWidget become extension_ui_request frames the client may
 * render or ignore - that path is ordinary rendering, covered by every
 * other test.) With hasUI false the extension must degrade to silent
 * no-ops at EVERY entry point: no render, no fetch. Activation itself
 * (registerCommand + four pi.on registrations) must also be safe with no
 * UI: it happens before any mode check and touches nothing but the
 * registration API. What is pinned here is falsifiable evidence only - zero
 * recorded writes (status/widget/notify) and zero fetches; runtime throws
 * are swallowed by design inside the handlers and cannot be asserted.
 */
import { expect, it } from "vitest";
import { activate, jsonResponse } from "./helpers.ts";
import { fixtureNormal } from "./helpers.ts";
import { makeFakePi } from "./fake-pi.ts";

const TRIGGERS: [string, Record<string, string>][] = [
  ["session_start", { reason: "startup" }],
  ["model_select", { source: "fake" }],
  ["agent_start", {}],
  ["agent_settled", {}],
];

it("activation with hasUI:false registers cleanly and touches no UI (#8)", () => {
  const fake = makeFakePi({ hasUI: false });
  expect(() => activate(fake)).not.toThrow();
  expect(fake.commands.has("kimi-usage")).toBe(true); // registration itself is UI-free
  expect(fake.statuses).toHaveLength(0);
  expect(fake.widgets).toHaveLength(0);
  expect(fake.notifications).toHaveLength(0);
});

it("every event trigger is a silent no-op with hasUI:false (#8)", async () => {
  const fake = makeFakePi({ hasUI: false, responses: [jsonResponse(fixtureNormal)] });
  activate(fake);
  for (const [event, payload] of TRIGGERS) {
    await fake.emit(event, payload);
  }
  await fake.settle();
  expect(fake.statuses).toHaveLength(0);
  expect(fake.widgets).toHaveLength(0);
  expect(fake.notifications).toHaveLength(0);
  expect(fake.fetchCalls).toHaveLength(0); // guarded before auth AND the network
});

it("the /kimi-usage command is a silent no-op with hasUI:false (#8)", async () => {
  const fake = makeFakePi({ hasUI: false, responses: [jsonResponse(fixtureNormal)] });
  activate(fake);
  await fake.invokeCommand("kimi-usage");
  await fake.settle();
  expect(fake.widgets).toHaveLength(0);
  expect(fake.statuses).toHaveLength(0);
  expect(fake.notifications).toHaveLength(0);
  expect(fake.fetchCalls).toHaveLength(0);
});
