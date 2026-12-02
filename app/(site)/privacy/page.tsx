import type { Metadata } from "next";
import { privacy, site } from "@/lib/site";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "How Dumraon Cab Service handles the information you share when booking a cab.",
  alternates: { canonical: "/privacy" },
};

export default function PrivacyPage() {
  return (
    <section className="mx-auto max-w-3xl px-5 py-14 md:px-8">
      <p className="font-mono text-xs font-semibold uppercase tracking-[0.18em] text-brand-strong">Legal</p>
      <h1 className="mt-2 font-display text-3xl font-semibold tracking-tight text-primary md:text-4xl">
        Privacy policy
      </h1>
      <div className="mt-6 space-y-5 leading-relaxed text-secondary">
        <p>
          {site.name} {privacy.intro}
        </p>
        <h2 className="pt-2 font-display text-lg font-semibold text-primary">What we collect</h2>
        <p>{privacy.collect}</p>
        <h2 className="pt-2 font-display text-lg font-semibold text-primary">How we use it</h2>
        <p>{privacy.use}</p>
        <h2 className="pt-2 font-display text-lg font-semibold text-primary">Your choices</h2>
        <p>
          To review or delete the information we hold about you, call {site.phoneDisplay} or email{" "}
          <a href={`mailto:${site.email}`} className="font-semibold text-brand-strong">{site.email}</a>{" "}
          — we will act on the request within a reasonable time.
        </p>
        <p className="text-sm">
          Questions about this policy: {site.phoneDisplay} · {site.email}.
        </p>
      </div>
    </section>
  );
}
