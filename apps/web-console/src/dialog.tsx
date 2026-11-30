'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function Dialog({ title, onClose, children, wide = false }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = ref.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={ref} aria-labelledby={titleId} className={wide ? 'dialog dialog--wide' : 'dialog'}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="dialog__header">
      <h2 id={titleId}>{title}</h2>
      <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
        <X size={20} aria-hidden />
      </button>
    </div>
    {children}
  </dialog>;
}
