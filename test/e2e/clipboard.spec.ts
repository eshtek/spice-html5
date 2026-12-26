/* The browser's clipboard reaching the guest: the text of a paste event is
   offered to the agent and answers its request, with no clipboard-read
   permission involved. */
import { expect, type SpiceClient, type SpiceControl, test } from "./fixtures";

const CLIPBOARD = 4;
const GRAB = 7;
const REQUEST = 8;
const SELECTION_CAP = 1 << 6;
/* selection u8 + 3 reserved, then the type: UTF-8 text. */
const HEAD = "0000000001000000";

const agent = async (spice: SpiceControl, type: number, since = -1) => (await spice.inbound("main", "agent_data", since)).filter((m) => m.fields.agentType === type);
const text = (m: { fields: Record<string, unknown> }) => new TextDecoder().decode(Uint8Array.from((m.fields.data as number[]).slice(8)));

/* The guest asks for the clipboard, and gets this. */
async function guestAsks(spice: SpiceControl) {
  const since = await spice.mark();
  await spice.send("main", "agentData", { type: REQUEST, dataHex: HEAD });
  await expect.poll(async () => (await agent(spice, CLIPBOARD, since)).length).toBe(1);
  return text((await agent(spice, CLIPBOARD, since))[0]);
}

/* readText() as the browser's policy would have it; counts the calls. */
const stubRead = (client: SpiceClient, answer: string | null) =>
  client.page.evaluate((a) => {
    const w = window as unknown as { reads: number };
    w.reads = 0;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: () => (w.reads++, a === null ? Promise.reject(new DOMException("refused", "NotAllowedError")) : Promise.resolve(a)),
        writeText: () => Promise.resolve(),
      },
    });
  }, answer);
const reads = (client: SpiceClient) => client.page.evaluate(() => (window as unknown as { reads: number }).reads);

const paste = (client: SpiceClient, value: string, selector = "#spice-screen canvas") =>
  client.page.evaluate(
    ([v, s]) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", v);
      const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
      /* Firefox drops the text of a DataTransfer given to the constructor. */
      Object.defineProperty(event, "clipboardData", { value: clipboardData });
      const target = document.querySelector<HTMLElement>(s)!;
      target.focus();
      target.dispatchEvent(event);
    },
    [value, selector] as const,
  );

test.beforeEach(async ({ client, spice }) => {
  await spice.reset({ agentConnected: true });
  await client.connectReady();
  await spice.send("main", "agentAnnounceCapabilities", { caps: SELECTION_CAP, request: 0 });
  await spice.send("display", "surfaceCreate", { width: 320, height: 240 });
  await expect(client.surface()).toBeVisible();
  await stubRead(client, null);
});

test("ctrl-V on the console fires a real paste event, and the guest still gets the key", async ({ client, spice }) => {
  await client.page.evaluate(() => {
    const t = document.createElement("textarea");
    t.value = "from the browser";
    document.body.appendChild(t);
    t.select();
  });
  await client.page.keyboard.press("ControlOrMeta+C");
  await client.page.evaluate(() => {
    document.querySelector("textarea")!.remove();
    document.querySelector<HTMLElement>("#spice-screen canvas")!.focus();
  });
  const since = await spice.mark();
  await client.page.keyboard.press("ControlOrMeta+V");
  await expect.poll(async () => (await agent(spice, GRAB, since)).length).toBeGreaterThan(0);
  await expect.poll(async () => (await spice.inbound("inputs", "key_down", since)).map((k) => k.fields.code)).toContain(0x2f);
  expect(await guestAsks(spice)).toBe("from the browser");
  expect(await reads(client)).toBe(0);
});

test("the paste shortcut is left to the browser by letter, and by position without Latin letters", async ({ client }) => {
  const left = (key: string, code: string) =>
    client.page.evaluate(
      ([key, code]) => document.querySelector("#spice-screen canvas")!.dispatchEvent(new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true })),
      [key, code] as const,
    );
  expect(await left("v", "KeyV")).toBe(true);
  expect(await left("V", "KeyV")).toBe(true);
  expect(await left("v", "Period")).toBe(true); /* Dvorak */
  expect(await left("k", "KeyV")).toBe(false); /* Dvorak */
  expect(await left("\u043c", "KeyV")).toBe(true); /* Russian */
});

test("a second paste replaces the first, and an identical one is offered again", async ({ client, spice }) => {
  for (const value of ["one", "two", "two"]) {
    const since = await spice.mark();
    await paste(client, value);
    await expect.poll(async () => (await agent(spice, GRAB, since)).length).toBe(1);
    expect(await guestAsks(spice)).toBe(value);
  }
});

test("a paste into a field of the page's own stays in the page", async ({ client, spice }) => {
  await client.page.evaluate(() => document.body.appendChild(Object.assign(document.createElement("input"), { id: "own" })));
  const since = await spice.mark();
  await paste(client, "a password", "#own");
  await client.page.waitForTimeout(200);
  expect(await agent(spice, GRAB, since)).toHaveLength(0);
});

test("a paste while the session is still connecting does not cost it the later ones", async ({ client, spice }) => {
  await client.disconnect();
  await spice.reset({ agentConnected: true, authDelayMs: 500 });
  const connected = client.connectReady();
  await client.page.evaluate(() => document.dispatchEvent(new ClipboardEvent("paste", { bubbles: true })));
  await connected;
  await spice.send("main", "agentAnnounceCapabilities", { caps: SELECTION_CAP, request: 0 });
  await spice.send("display", "surfaceCreate", { width: 320, height: 240 });
  await expect(client.surface()).toBeVisible();
  await paste(client, "after");
  expect(await guestAsks(spice)).toBe("after");
});

test("once the window has lost focus a direct read is preferred, with the last paste behind it", async ({ client, spice }) => {
  await paste(client, "old");
  await client.page.evaluate(() => window.dispatchEvent(new Event("blur")));
  expect(await guestAsks(spice)).toBe("old");
  expect(await reads(client)).toBe(1);
  await stubRead(client, "copied elsewhere");
  expect(await guestAsks(spice)).toBe("copied elsewhere");
  await paste(client, "new");
  expect(await guestAsks(spice)).toBe("new");
});

test("what the guest copied replaces an older paste", async ({ client, spice }) => {
  await paste(client, "old");
  await spice.send("main", "agentData", { type: CLIPBOARD, dataHex: HEAD + Buffer.from("from the guest").toString("hex") });
  await expect.poll(() => guestAsks(spice)).toBe("from the guest");
});

test("after stop() a paste is ignored", async ({ client }) => {
  await client.disconnect();
  expect((await client.counters()).pasteListeners).toBe(0);
  await paste(client, "late", "body");
  expect(client.pageErrors).toEqual([]);
});
