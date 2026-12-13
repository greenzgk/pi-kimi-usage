/**
 * #8 leak audit, executable half: the Bearer token and raw response bodies
 * must never reach any string the extension records through setStatus,
 * setWidget or notify - neither the footer bar, the broken bar, nor any
 * panel row. The sweep also pins network scope: requests touch only the
 * two region usage hosts and carry only the bearer header.
 * Every scenario plants the same sentinels where they could realistically
 * ride along: the token in the auth config, the body marker inside refused
 * bodies, transport error messages, and an ignored extra field of a SUCCESS
 * payload (parse only lifts whitelisted fields - nothing else is rendered).
 */
import { expect, it } from "vitest";
import {
  activate,
  BAR_ERROR,
  expireTtl,
  FALLBACK_URL,
  fixtureNormal,
  httpError,
  PRIMARY_URL,
  TITLE,
} from "./helpers.ts";
import { makeFakePi, type FakePi, type RecordedFetch } from "./fake-pi.ts";

const TOKEN = "tok-SUPERSECRET-8f31a2";
const BODY = "RAWBODY-SENTINEL-9d2c";

function leakySuccess(): Response {
  const payload = JSON.parse(fixtureNormal) as Record<string, unknown>;
  payload.debug = TOKEN + " " + BODY; // ignored by the parser - must never render

  return new Response(JSON.stringify(payload), { status: 200 });
}
function refused(status: number): Response {
  return httpError(
    status,
    JSON.stringify({ error: { message: "refused: " + TOKEN + " " + BODY } }),
  );
}
function transport(): Error {
  return new Error("connect ECONNREFUSED " + TOKEN + " " + BODY);
}

/** Every string the extension recorded via setStatus/setWidget/notify. */
function recorded(fake: FakePi): string[] {
  return [
    ...fake.statuses.map((s) => s.text),
    ...fake.widgets.flatMap((w) => w.lines ?? []),
    ...fake.notifications.map((n) => n.message),
  ].filter((t): t is string => t !== undefined);
}
function assertClean(fake: FakePi): void {
  const texts = recorded(fake);
  expect(texts.length).toBeGreaterThan(0); // not vacuously clean: it rendered
  // Bare fragments too, not just the full sentinels: a render that truncated
  // the token mid-string would slip past a whole-sentinel check alone.
  for (const text of texts) {
    for (const needle of [TOKEN, BODY, "SUPERSECRET", "RAWBODY"]) {
      expect(text, needle).not.toContain(needle);
    }
  }
  // Network scope: only the two region usage hosts, only the bearer header.
  for (const call of fake.fetchCalls) {
    expect([PRIMARY_URL, FALLBACK_URL], call.url).toContain(call.url);
    expect(Object.keys(call.headers), call.url).toEqual(["authorization"]);
  }
}

it("a successful read and panel render neither the bearer nor body extras (#8)", async () => {
  const fake = makeFakePi({
    auth: { apiKey: TOKEN },
    responses: [leakySuccess(), leakySuccess()],
  });
  activate(fake);
  await fake.emit("session_start", { reason: "startup" });
  await fake.settle();
  await fake.invokeCommand("kimi-usage"); // forced read for the panel
  expect(fake.fetchCalls).toHaveLength(2);
  const first = fake.fetchCalls[0] as RecordedFetch;
  expect(first.headers.authorization).toBe("Bearer " + TOKEN); // sentinel really flowed
  assertClean(fake);
  expect(fake.latestWidget()?.lines?.length).toBeGreaterThan(1); // panel really showed rows
});

it("a refused exchange (401 both hosts) leaks neither token nor body into footer or panel (#8)", async () => {
  const fake = makeFakePi({
    auth: { apiKey: TOKEN },
    responses: [refused(401), refused(401), refused(401), refused(401)],
  });
  activate(fake);
  await fake.emit("session_start", { reason: "startup" });
  await fake.settle();
  expect(fake.latestStatus()).toBe(BAR_ERROR);
  await fake.invokeCommand("kimi-usage"); // forced exchange fails again
  expect(fake.latestWidget()?.lines).toEqual([TITLE, "login required"]);
  assertClean(fake);
});

it("transport failures leak neither token nor error text into footer or panel (#8)", async () => {
  const fake = makeFakePi({
    auth: { apiKey: TOKEN },
    responses: [transport(), transport(), transport(), transport()],
  });
  activate(fake);
  await fake.emit("session_start", { reason: "startup" });
  await fake.settle();
  expect(fake.latestStatus()).toBe(BAR_ERROR);
  expireTtl(fake);
  await fake.invokeCommand("kimi-usage");
  expect(fake.latestWidget()?.lines).toEqual([TITLE, "network unreachable"]);
  assertClean(fake);
});

it("a 200 whose body is not usage leaks neither token nor raw text (#8)", async () => {
  const junk = () => new Response("not json: " + TOKEN + " " + BODY, { status: 200 });
  const fake = makeFakePi({ auth: { apiKey: TOKEN }, responses: [junk(), junk()] });
  activate(fake);
  await fake.emit("session_start", { reason: "startup" });
  await fake.settle();
  expect(fake.latestStatus()).toBe(BAR_ERROR);
  await fake.invokeCommand("kimi-usage");
  expect(fake.latestWidget()?.lines).toEqual([TITLE, "usage unavailable"]);
  assertClean(fake);
});
