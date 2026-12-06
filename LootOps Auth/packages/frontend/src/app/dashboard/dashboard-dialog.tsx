'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function DashboardDialog({ title, busy, onClose, children }: {
  title: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-label={title}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      className="dashboard-dialog m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-xl overflow-y-auto overscroll-contain rounded-2xl border border-[#dbe5e5] bg-white p-4 shadow-xl backdrop:bg-[#0c163e]/40 sm:p-6"
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <h2 className="pt-2 text-lg font-semibold text-[#0c163e]">{title}</h2>
        <button type="button" aria-label="Close dialog" onClick={onClose} disabled={busy}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-[#526170] hover:bg-[#effbf6] disabled:opacity-50">
          <X size={19} aria-hidden="true" />
        </button>
      </div>
      {children}
    </dialog>
  );
}
