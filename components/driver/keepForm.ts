"use client";

import { startTransition } from "react";

// React 19 clears a form after its `action` runs, so a server-side error (a bad
// UPI ID, a plate in the wrong format) wiped everything the driver had typed.
// Submitting through onSubmit + a transition does the same work without the
// reset. Keep `action={...}` on the form too, so it still works before JS loads.
export function keepValues(dispatch: (fd: FormData) => void) {
  return (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
    startTransition(() => dispatch(fd));
  };
}
