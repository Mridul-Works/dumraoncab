"use client";

import { useActionState, useEffect, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import Icon from "@/components/admin/Icon";
import { acceptTrip, declineTrip, setAvailable, type ActionState } from "@/app/driver/actions";
import { RadioRow } from "./fields";
import { declineReasons } from "./rules";
import { Sheet } from "./Sheet";
import { Busy, btnClass, Facts, Route, Tag } from "./ui";

// Today's date from the phone, shown at once on the Today loading screen
// (10.23) before the server answers: "Fri 30 Oct".
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const noSub = () => () => {};
export function PhoneDate() {
  const text = useSyncExternalStore(
    noSub,
    () => {
      const d = new Date();
      return `${DAY_NAMES[d.getDay()]} ${d.getDate()} ${MONTH_NAMES[d.getMonth()]}`;
    },
    () => "",
  );
  return <>{text || "\u00a0"}</>;
}

// Figma 10.18 / 10.20 / 10.21: the Available switch card on the Dashboard.
export function AvailableSwitch({ on, paused, pausedNote }: { on: boolean; paused?: boolean; pausedNote?: string }) {
  const [value, setValue] = useState(on);
  const [pending, start] = useTransition();
  const shown = paused ? false : value;
  return (
    <div className={`flex items-center gap-[12px] rounded-lg border border-gray-100 bg-layer p-[16px] ${paused ? "opacity-50" : ""}`}>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="type-ui text-primary">{paused || shown ? "Available for trips" : "Off duty"}</span>
        <span className="type-body-sm text-secondary">
          {paused ? pausedNote : shown ? "The office can send you trips" : "No new trips. Booked trips stay."}
        </span>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={shown}
        aria-label="Available for trips"
        disabled={paused || pending}
        onClick={() => {
          const next = !value;
          setValue(next);
          start(() => setAvailable(next));
        }}
        className="-m-[12px] grid min-h-[44px] min-w-[60px] place-items-center"
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- toggle art from the design */}
        <img src={`/admin-icons/${shown ? "toggle-on" : "toggle-off"}.svg`} alt="" width={36} height={20} />
      </button>
    </div>
  );
}

// Looks for new trips while Today is open (no push service in this app).
export function AutoRefresh({ seconds = 20 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    // Keep polling in the background too (browsers slow it down, but a request
    // can still arrive and notify), and catch up the moment the app is reopened.
    const t = setInterval(() => {
      if (navigator.onLine) router.refresh();
    }, seconds * 1000);
    const onShow = () => document.visibilityState === "visible" && navigator.onLine && router.refresh();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [router, seconds]);
  return null;
}

// Per-device memory of trip requests already alerted / answered. Kept in
// localStorage so it survives reopening the app, and so a stale copy of the
// data (demo storage: each server instance has its own) can't bring back a
// request the driver already answered.
const MARKS = "dc-marks";
const markListeners = new Set<() => void>();
function readMarks(): string {
  try {
    return localStorage.getItem(MARKS) ?? "";
  } catch {
    return "";
  }
}
function hasMark(mark: string) {
  return readMarks().split(" ").includes(mark);
}
function addMark(mark: string) {
  try {
    const list = readMarks().split(" ").filter(Boolean).filter((m) => m !== mark);
    list.push(mark);
    localStorage.setItem(MARKS, list.slice(-200).join(" "));
  } catch {
    // private mode: nothing to remember with
  }
  markListeners.forEach((l) => l());
}
function useMark(mark: string) {
  return useSyncExternalStore(
    (l) => {
      markListeners.add(l);
      window.addEventListener("storage", l);
      return () => {
        markListeners.delete(l);
        window.removeEventListener("storage", l);
      };
    },
    () => hasMark(mark),
    () => false,
  );
}

// Short alert sound + notification, once per trip request on this device.
export function useAlertOnce(key: string, text: string, skip = false) {
  useEffect(() => {
    if (skip) return;
    const seen = `alert:${key}`;
    if (hasMark(seen)) return;
    addMark(seen);
    // Browsers keep sound off until the page has been tapped once. If it can't
    // play now, ring on the driver's next tap instead of losing the alert.
    let waiting = false;
    const ringOnTap = () => {
      stopWaiting();
      void ring();
    };
    const stopWaiting = () => {
      if (!waiting) return;
      waiting = false;
      window.removeEventListener("pointerdown", ringOnTap);
      window.removeEventListener("keydown", ringOnTap);
    };
    void ring().then((played) => {
      if (played) return;
      waiting = true;
      window.addEventListener("pointerdown", ringOnTap);
      window.addEventListener("keydown", ringOnTap);
    });
    try {
      if (document.visibilityState !== "visible" && Notification.permission === "granted") new Notification("Dumraon Cab", { body: text });
    } catch {
      // no notifications here
    }
    navigator.vibrate?.([300, 150, 300]);
    return stopWaiting;
  }, [key, text, skip]);
}

// Three short beeps. Resolves false when the browser won't play sound yet.
async function ring(): Promise<boolean> {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    if (ctx.state === "suspended") await ctx.resume().catch(() => {});
    if (ctx.state !== "running") {
      void ctx.close();
      return false;
    }
    [0, 0.35, 0.7].forEach((at) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.25, ctx.currentTime + at);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + at + 0.3);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + 0.3);
    });
    setTimeout(() => void ctx.close(), 1500);
    return true;
  } catch {
    return false;
  }
}

// Seconds left to answer, ticking every second (0 once the time ran out).
function useSecondsLeft(until: number, expired: boolean) {
  const [now, setNow] = useState(() => (expired ? until : until - 1000));
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, []);
  return Math.max(0, Math.round((until - now) / 1000));
}

export type OfferView = {
  id: string;
  when: string; // "Sat 31 Oct · 4:30 AM"
  from: string;
  to: string;
  fromTime?: string;
  toTime?: string;
  distance: string;
  passengers: string;
  share: string;
  deadline: number; // ms
  expired?: boolean; // the answer time already ran out when the page was built
  officeTel: string; // tel: link for 10.27
};

// Figma 10.25 New trip request → 10.26 Can't take it, or 10.27 Request timed
// out when the answer time runs out (the office gives it to another driver).
export function OfferSheet({ offer, back = "Back to Today" }: { offer: OfferView; back?: string }) {
  const [step, setStep] = useState<"ask" | "decline">("ask");
  const [accepting, start] = useTransition();
  const [acceptError, setAcceptError] = useState<string>();
  // A new offer of the same booking (office re-sends it) has a new deadline.
  const request = `${offer.id}@${offer.deadline}`;
  // Hide the request on this device only once the office has the answer.
  const [state, action, declining] = useActionState<ActionState, FormData>(async (prev, fd) => {
    const result = await declineTrip(prev, fd);
    if (result?.ok) addMark(`answered:${request}`);
    return result;
  }, undefined);
  const answered = useMark(`answered:${request}`);
  const left = useSecondsLeft(offer.deadline, !!offer.expired);
  useAlertOnce(request, `New trip from the office: ${offer.when}`, answered || !!offer.expired);

  if (answered) return null;

  const facts = (
    <>
      <p className="type-h2 text-primary">{offer.when}</p>
      <Route from={offer.from} to={offer.to} fromTime={offer.fromTime} toTime={offer.toTime} />
      <Facts
        tone="soft"
        items={[
          { label: "Distance", value: offer.distance },
          { label: "Passengers", value: offer.passengers },
          { label: "Your share", value: offer.share, brand: true },
        ]}
      />
    </>
  );

  // 10.27 Request timed out
  if (left === 0 && step === "ask")
    return (
      <Sheet open label="This trip went to another driver" handle>
        <div className="flex items-center gap-[8px]">
          <span className="flex-1 type-ui text-primary">This trip went to another driver</span>
          <Tag tone="amber">Time ran out</Tag>
        </div>
        {facts}
        <div className="flex flex-col gap-[4px]">
          <button type="button" onClick={() => addMark(`answered:${request}`)} className={btnClass("primary")}>
            {back}
          </button>
          <a href={offer.officeTel} className={btnClass("ghost")}>
            Call the office
          </a>
        </div>
      </Sheet>
    );

  if (step === "decline")
    return (
      <Sheet open label="Why can’t you take it?" handle onClose={() => setStep("ask")}>
        <form action={action} className="flex flex-col gap-[16px]">
          <input type="hidden" name="id" value={offer.id} />
          <h2 className="type-h3 text-primary">Why can’t you take it?</h2>
          <div className="flex flex-col gap-[12px]" role="radiogroup">
            {declineReasons.map((r, i) => (
              <RadioRow key={r} name="reason" value={r} label={r} defaultChecked={i === 0} />
            ))}
          </div>
          <p className="type-body-sm text-secondary">The office gets your answer and gives the trip to another driver.</p>
          {state?.error && <p className="type-body-sm text-negative">{state.error}</p>}
          <button type="submit" disabled={declining} className={btnClass("primary")}>
            <Busy on={declining} text="Sending…">Send to office</Busy>
          </button>
        </form>
      </Sheet>
    );

  return (
    <Sheet open label="New trip from the office" handle>
      <div className="flex items-center gap-[8px]">
        <span className="flex-1 type-ui text-primary">New trip from the office</span>
        <Tag tone="amber">{`Answer in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`}</Tag>
      </div>
      {facts}
      <div className="flex flex-col gap-[4px]">
        {acceptError && <p className="type-body-sm text-negative" role="alert">{acceptError}</p>}
        <button type="button" disabled={accepting} onClick={() => {
            setAcceptError(undefined);
            // Success redirects to the trip; the request is then no longer an offer.
            start(async () => {
              try {
                const result = await acceptTrip(offer.id);
                if (result?.error) setAcceptError(result.error);
              } catch (e) {
                if (String((e as { digest?: string })?.digest ?? "").startsWith("NEXT_REDIRECT")) throw e;
                setAcceptError("No signal. Check your connection and try again.");
              }
            });
          }} className={btnClass("primary")}>
          <Busy on={accepting} text="Taking the trip…">
            <Icon name="check" size={16} />
            Take this trip
          </Busy>
        </button>
        <button type="button" disabled={accepting} onClick={() => setStep("decline")} className={btnClass("ghost")}>
          I can’t take it
        </button>
      </div>
    </Sheet>
  );
}

// 10.40 is shown "with a sound, so it is not missed".
export function CancelAlert({ id, moved = false }: { id: string; moved?: boolean }) {
  useAlertOnce(moved ? `moved-${id}` : `cancel-${id}`, moved ? "The office moved a trip to another driver." : "The office cancelled a trip.");
  return null;
}
