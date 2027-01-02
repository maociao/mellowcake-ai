'use client';

import { useEffect, useRef } from 'react';

/** A pop-up that asks before something is deleted. Escape or a click outside keeps it. */
export default function ConfirmDialog({ title, children, confirmLabel = 'Delete', onConfirm, onCancel }: {
    title: string;
    children: React.ReactNode;
    confirmLabel?: string;
    onConfirm: () => void;
    onCancel: () => void;
}) {
    const cancelRef = useRef<HTMLButtonElement>(null);
    // The latest handler, without running the effect again for every new function the parent passes.
    const cancel = useRef(onCancel);
    cancel.current = onCancel;
    useEffect(() => {
        cancelRef.current?.focus();
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel.current(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, []);

    return (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center p-4 z-[9999]" onClick={onCancel}>
            <div role="alertdialog" aria-modal="true" aria-label={title} className="bg-gray-800 rounded-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
                <h2 className="text-xl font-bold mb-4 text-red-500">{title}</h2>
                <div className="text-gray-300 mb-6">{children}</div>
                <div className="flex justify-end space-x-3">
                    <button ref={cancelRef} type="button" onClick={onCancel} className="px-4 py-2 text-gray-400 hover:text-white">Cancel</button>
                    <button type="button" onClick={onConfirm} className="bg-red-600 hover:bg-red-500 text-white px-4 py-2 rounded">{confirmLabel}</button>
                </div>
            </div>
        </div>
    );
}
