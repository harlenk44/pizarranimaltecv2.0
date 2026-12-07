import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { speakLotteryResult, stopAllAudio } from "@/lib/lottery-audio";

describe("lottery-audio playback & fallback", () => {
  const originalFetch = globalThis.fetch;
  const originalAudioContext = window.AudioContext;
  const originalSpeechSynthesis = window.speechSynthesis;
  const originalSpeechUtterance = globalThis.SpeechSynthesisUtterance;
  const originalAudio = globalThis.Audio;

  beforeEach(() => {
    vi.restoreAllMocks();
    stopAllAudio();
  });

  afterEach(() => {
    stopAllAudio();
    globalThis.fetch = originalFetch;
    window.AudioContext = originalAudioContext;
    Object.defineProperty(window, "speechSynthesis", {
      value: originalSpeechSynthesis,
      configurable: true,
      writable: true,
    });
    globalThis.SpeechSynthesisUtterance = originalSpeechUtterance;
    globalThis.Audio = originalAudio;
  });

  it("splits long agency_voice announcements into <=180 char chunks so /api/tts never returns concatenated MP3 streams", async () => {
    const requestedTexts: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "https://example.com");
      requestedTexts.push(url.searchParams.get("text") || "");
      return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]).buffer, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }) as typeof fetch;

    const scheduledSources: Array<{
      start: ReturnType<typeof vi.fn>;
      onended: (() => void) | null;
    }> = [];
    class MockAudioContext {
      state: AudioContextState = "running";
      currentTime = 1;
      destination = {};
      resume = vi.fn(async () => {});
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn() }));
      decodeAudioData = vi.fn(async () => ({ duration: 1.5 }) as AudioBuffer);
      createBuffer = vi.fn(() => ({}) as AudioBuffer);
      createBufferSource = vi.fn(() => {
        const src = {
          buffer: null as AudioBuffer | null,
          playbackRate: { value: 1 },
          connect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          disconnect: vi.fn(),
          onended: null as (() => void) | null,
        };
        scheduledSources.push(src);
        return src;
      });
    }
    window.AudioContext = MockAudioContext as unknown as typeof AudioContext;

    const onStart = vi.fn();
    const onEnd = vi.fn();

    const promise = speakLotteryResult({
      gameName: "Lotto Activo RD Internacional",
      drawTime: "10:00:00",
      animalNumber: 34,
      animalName: "Venado",
      animalLabel: "34",
      onStart,
      onEnd,
      settings: {
        engine: "agency_voice",
        voiceUri: "",
        rate: 0.98,
        pitch: 1.02,
        playChime: false,
      },
    });

    await vi.waitFor(() => {
      expect(scheduledSources.length).toBeGreaterThanOrEqual(2);
    });

    expect(requestedTexts.length).toBeGreaterThanOrEqual(2);
    for (const chunk of requestedTexts) {
      expect(chunk.length).toBeLessThanOrEqual(180);
    }

    expect(onStart).toHaveBeenCalledTimes(1);
    // Simulate end of last scheduled chunk
    scheduledSources[scheduledSources.length - 1]!.onended?.();
    await promise;
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("does not duplicate /api/tts requests on failure and emits pizarra:audio-blocked when SpeechSynthesis is canceled", async () => {
    const fetchMock = vi.fn(async () => new Response("error", { status: 502 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    class MockSpeechUtterance {
      text: string;
      lang = "";
      rate = 1;
      pitch = 1;
      volume = 1;
      voice: SpeechSynthesisVoice | null = null;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((ev: { error: string }) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
    globalThis.SpeechSynthesisUtterance =
      MockSpeechUtterance as unknown as typeof SpeechSynthesisUtterance;

    const speakSpy = vi.fn((utt: MockSpeechUtterance) => {
      setTimeout(() => {
        utt.onerror?.({ error: "canceled" });
      }, 10);
    });
    Object.defineProperty(window, "speechSynthesis", {
      value: {
        speaking: false,
        pending: false,
        paused: false,
        getVoices: () => [{ lang: "es-419", name: "Spanish", voiceURI: "es-419" }],
        cancel: vi.fn(),
        resume: vi.fn(),
        speak: speakSpy,
      },
      configurable: true,
      writable: true,
    });

    const blockedListener = vi.fn();
    window.addEventListener("pizarra:audio-blocked", blockedListener);

    const onEnd = vi.fn();
    await speakLotteryResult({
      gameName: "Lotto Activo",
      drawTime: "11:00:00",
      animalNumber: 5,
      animalName: "León",
      animalLabel: "05",
      onEnd,
      settings: {
        engine: "agency_voice",
        voiceUri: "",
        rate: 0.98,
        pitch: 1.02,
        playChime: false,
      },
    });

    window.removeEventListener("pizarra:audio-blocked", blockedListener);

    // Only 1 request for the <=180-char phrase (zero duplicate retry after failed prefetch)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const spokenLotteryUtterances = speakSpy.mock.calls
      .map(([utt]) => utt)
      .filter((utt) => utt.text.trim().length > 0);
    expect(spokenLotteryUtterances).toHaveLength(1);
    expect(blockedListener).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });
});
