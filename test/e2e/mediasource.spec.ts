/* Playback through MediaSource and an audio element, the path a browser
   without WebCodecs takes. The packets are real opus: 10 ms of silence. */
import { expect, type SpiceClient, type SpiceControl, test } from "./fixtures";

const AUDIO_CHANNELS = [
  { type: 2, id: 0 },
  { type: 3, id: 0 },
  { type: 4, id: 0 },
  { type: 5, id: 0 },
];
const SILENCE = "f4fffe";
const T0 = 1000;

interface Playback {
  audio?: HTMLAudioElement;
  media_source?: MediaSource;
  source_buffer?: SourceBuffer;
  gesture_listener?: unknown;
}

const probe = (client: SpiceClient) =>
  client.page.evaluate(() => {
    const p = (window as unknown as { harness: { sc: { playback: Playback } } }).harness.sc.playback;
    const b = p.audio?.buffered;
    return {
      elements: document.querySelectorAll("audio").length,
      same: Boolean(p.audio) && p.audio === (window as unknown as { kept?: HTMLAudioElement }).kept,
      ready: Boolean(p.source_buffer),
      time: p.audio?.currentTime ?? -1,
      paused: p.audio?.paused ?? true,
      duration: p.media_source?.duration ?? NaN,
      end: b?.length ? b.end(b.length - 1) : 0,
      error: p.audio?.error?.message ?? null,
      waiting: Boolean(p.gesture_listener),
    };
  });

async function start(spice: SpiceControl) {
  await spice.send("playback", "playbackStart", { channels: 2, frequency: 48000, time: T0 });
  await spice.send("playback", "playbackMode", { time: T0, mode: 3 });
}

const packets = (spice: SpiceControl, from: number, count: number) =>
  spice.run(...Array.from({ length: count }, (_, i) => ({ cmd: "send" as const, channel: "playback", msg: "playbackData", args: { time: T0 + from + i * 10, dataHex: SILENCE } })));

/* Playing, with the click a browser may insist on before audio starts. */
async function playing(client: SpiceClient, spice: SpiceControl) {
  await start(spice);
  await expect.poll(async () => (await probe(client)).ready).toBe(true);
  await client.page.mouse.click(5, 5);
  await packets(spice, 0, 100);
  await expect.poll(async () => (await probe(client)).time).toBeGreaterThan(0.2);
}

test.beforeEach(async ({ client, spice }) => {
  await client.page.evaluate(() => {
    delete (window as unknown as { AudioDecoder?: unknown }).AudioDecoder;
  });
  const supported = await client.page.evaluate(() => "MediaSource" in window && MediaSource.isTypeSupported('audio/webm; codecs="opus"'));
  test.skip(!supported, "no opus in MediaSource");
  await spice.reset({ channels: AUDIO_CHANNELS });
  await client.connectReady({ channels: ["display", "inputs", "cursor", "playback"] });
});

test("a stream is buffered and the playhead advances through it", async ({ client, spice }) => {
  await playing(client, spice);
  const p = await probe(client);
  expect(p.elements).toBe(1);
  expect(p.error).toBeNull();
  /* Finite, or Firefox seeks to a live edge at infinity. */
  expect(Number.isFinite(p.duration)).toBe(true);
  expect(client.pageErrors).toEqual([]);
});

test("a refused autoplay waits for a gesture, then plays", async ({ client, spice }) => {
  await client.page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    let allowed = false;
    document.addEventListener("pointerdown", () => (allowed = true), { capture: true, once: true });
    HTMLMediaElement.prototype.play = function () {
      return allowed ? play.call(this) : Promise.reject(new DOMException("no gesture", "NotAllowedError"));
    };
    const set = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (k: string, v: string) {
      if (!(this instanceof HTMLAudioElement && k === "autoplay")) set.call(this, k, v);
    };
  });
  await start(spice);
  await expect.poll(async () => (await probe(client)).waiting).toBe(true);
  await packets(spice, 0, 100);
  expect((await probe(client)).paused).toBe(true);
  await client.page.mouse.click(5, 5);
  await expect.poll(async () => (await probe(client)).time).toBeGreaterThan(0.2);
  expect(client.pageErrors).toEqual([]);
});

test("the audio element survives a guest's stop and start, and the silence between them is skipped", async ({ client, spice }) => {
  await playing(client, spice);
  await client.page.evaluate(() => {
    const w = window as unknown as { kept?: HTMLAudioElement; harness: { sc: { playback: Playback } } };
    w.kept = w.harness.sc.playback.audio;
  });
  await spice.send("playback", "playbackStop", {});
  await start(spice);
  /* The guest was silent for a minute; the server's clock was not. */
  await packets(spice, 60_000, 100);
  await expect.poll(async () => (await probe(client)).end).toBeGreaterThan(60);
  /* Data keeps arriving, as it does from a guest, while the playhead runs
     into the hole; Chromium stops short of its edge. */
  for (let i = 0; i < 20; i++) {
    await packets(spice, 61_000 + i * 100, 10);
    await client.page.waitForTimeout(100);
  }
  await expect.poll(async () => (await probe(client)).time).toBeGreaterThan(60);
  const p = await probe(client);
  expect(p.same).toBe(true);
  expect(p.elements).toBe(1);
  expect(client.pageErrors).toEqual([]);
});

test("a mode the player refuses before the source opens leaves nothing behind, and opus still plays after it", async ({ client, spice }) => {
  /* Both in one go, so the refusal lands before sourceopen does. */
  await spice.run(
    { cmd: "send", channel: "playback", msg: "playbackStart", args: { channels: 2, frequency: 48000, time: T0 } },
    { cmd: "send", channel: "playback", msg: "playbackMode", args: { time: T0, mode: 2 } },
  );
  await expect.poll(() => client.messages()).toContainEqual(expect.stringMatching(/cannot handle mode 2/));
  await client.page.waitForTimeout(300);
  expect(await probe(client)).toMatchObject({ elements: 0, ready: false });
  expect(client.pageErrors).toEqual([]);
  await playing(client, spice);
  expect(client.pageErrors).toEqual([]);
});

test("stopping the session removes the element and revokes its URL", async ({ client, spice }) => {
  await playing(client, spice);
  await client.disconnect();
  await expect(client.page.locator("audio")).toHaveCount(0);
  const c = await client.counters();
  expect(c.objectUrlsCreated).toBe(c.objectUrlsRevoked);
  expect(client.pageErrors).toEqual([]);
});
