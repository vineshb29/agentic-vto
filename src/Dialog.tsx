import { useCallback, useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

export default function Dialog({ open, title, children, onClose, canClose }: { open: boolean; title: string; children: ReactNode; onClose: () => void; canClose?: () => boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const requestClose = useCallback(() => { if (!canClose || canClose()) onClose(); }, [canClose, onClose]);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) { returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; dialog.showModal(); }
    if (!open && dialog.open) { dialog.close(); returnFocus.current?.focus({ preventScroll: true }); }
  }, [open]);
  useEffect(() => () => { ref.current?.close(); returnFocus.current?.focus({ preventScroll: true }); }, []);
  return <dialog ref={ref} className="studio-dialog" aria-labelledby={titleId} onCancel={event => { event.preventDefault(); requestClose(); }} onClick={event => { if (event.target === ref.current) { const box = ref.current.getBoundingClientRect(); if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) requestClose(); } }}><header className="dialog-heading"><h2 id={titleId}>{title}</h2><button className="icon-button" aria-label="Venster sluiten" onClick={requestClose} autoFocus><X size={20}/></button></header><div className="dialog-content">{children}</div></dialog>;
}
