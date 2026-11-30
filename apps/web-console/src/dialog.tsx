'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function Dialog({ title, onClose, children, wide = false, split = false }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  split?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = ref.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const className = split ? 'dialog dialog--wide dialog--split' : wide ? 'dialog dialog--wide' : 'dialog';
  return <dialog ref={ref} aria-labelledby={titleId} className={className}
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
