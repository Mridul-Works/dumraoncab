-- 0002_rate_limits: shared counters for sign-in throttling and flood guards.
--
-- Until now these lived in each server's memory, so on Vercel every instance
-- had its own count and a restart cleared it. lib/rateLimit.ts uses this table
-- when STORAGE=postgres (Redis or memory otherwise). Rows are short-lived:
-- expired ones are deleted from time to time by lib/pg/rateLimit.ts.

create table rate_limits (
  key        text primary key,
  hits       integer not null check (hits > 0),
  started_at timestamptz not null,
  expires_at timestamptz not null,
  check (expires_at > started_at)
);

create index rate_limits_expires_idx on rate_limits (expires_at);

comment on table rate_limits is 'Counters for lib/rateLimit.ts: wrong admin passwords, driver sign-in code requests, website booking requests. One row per counter; the window starts at its first hit.';
comment on column rate_limits.key is 'What is counted, e.g. "admin-login:ip:1.2.3.4", "otp-send:all" or "booking-post:ip:1.2.3.4".';
comment on column rate_limits.hits is 'Hits since started_at.';
comment on column rate_limits.started_at is 'First hit of the current window.';
comment on column rate_limits.expires_at is 'When the window ends; the next hit after this starts a new window at 1.';
