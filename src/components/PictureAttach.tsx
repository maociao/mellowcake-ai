'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/** Addresses of pictures the user sent start like this (see src/lib/sent-pictures.ts). */
export const isSentPicture = (src: string) => src.startsWith('/api/avatars/sent_');

const MAX_PICTURES = 4;
const MAX_SIDE = 1280;

/**
 * Makes a picture small enough to send: at most 1280 pixels on its long side, as a JPEG.
 * Drawing it anew also drops what a camera stores inside the file, such as where it was taken.
 * A file the browser cannot draw is sent as it is and the server decides.
 */
async function shrink(file: File): Promise<Blob> {
    try {
        const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = canvas.getContext('2d');
        if (!context) return file;
        // A see-through picture would turn black as a JPEG.
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
        return blob || file;
    } catch {
        return file;
    }
}

/** Pictures waiting in the message box to be sent with the next message. */
export function usePictureAttachments() {
    const [enabled, setEnabled] = useState(false);
    const [attached, setAttached] = useState<string[]>([]);
    const [uploading, setUploading] = useState(0);
    const [error, setError] = useState('');
    const count = useRef(0);

    useEffect(() => {
        fetch('/api/chat/pictures')
            .then(res => (res.ok ? res.json() : { enabled: false }))
            .then(data => setEnabled(data.enabled === true))
            .catch(() => setEnabled(false));
    }, []);

    const addFiles = useCallback(async (files: Iterable<File>) => {
        setError('');
        for (const file of files) {
            if (!file.type.startsWith('image/')) continue;
            if (count.current >= MAX_PICTURES) {
                setError(`At most ${MAX_PICTURES} pictures per message.`);
                break;
            }
            count.current++;
            setUploading(n => n + 1);
            try {
                const form = new FormData();
                form.append('file', await shrink(file), 'picture.jpg');
                const res = await fetch('/api/chat/pictures', { method: 'POST', body: form });
                if (!res.ok) throw new Error((await res.text()) || 'Upload failed');
                const { path } = await res.json();
                setAttached(list => [...list, path]);
            } catch (e) {
                count.current--;
                setError(e instanceof Error && e.message.length < 120 ? e.message : 'The picture could not be attached.');
            } finally {
                setUploading(n => n - 1);
            }
        }
    }, []);

    const remove = useCallback((address: string) => {
        setAttached(list => {
            const next = list.filter(a => a !== address);
            count.current = Math.max(0, count.current - (list.length - next.length));
            return next;
        });
    }, []);

    const clear = useCallback(() => {
        count.current = 0;
        setAttached([]);
        setError('');
    }, []);

    /** Puts back pictures of a message that did not get through (they are still stored on the server). */
    const restore = useCallback((addresses: string[]) => {
        if (addresses.length === 0) return;
        setAttached(list => {
            const next = [...list, ...addresses.filter(a => !list.includes(a))];
            count.current = next.length;
            return next;
        });
    }, []);

    return { enabled, attached, uploading: uploading > 0, error, addFiles, remove, clear, restore };
}

type Attachments = ReturnType<typeof usePictureAttachments>;

/** The paperclip (files or gallery) and, on phones and tablets, a camera button. */
export function AttachButtons({ pictures, disabled }: { pictures: Attachments; disabled?: boolean }) {
    const fileInput = useRef<HTMLInputElement>(null);
    const cameraInput = useRef<HTMLInputElement>(null);
    if (!pictures.enabled) return null;

    const onPicked = (event: React.ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.target.files || []);
        event.target.value = ''; // so the same picture can be picked again
        void pictures.addFiles(files);
    };
    const button = 'p-2 text-gray-400 hover:text-blue-400 transition-colors rounded-full hover:bg-gray-800 disabled:opacity-50';

    return (
        <>
            <input ref={fileInput} type="file" accept="image/*" multiple hidden onChange={onPicked} />
            <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={onPicked} />
            <button type="button" onClick={() => fileInput.current?.click()} disabled={disabled} className={button} title="Attach a picture" aria-label="Attach a picture">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M18.375 12.739l-7.693 7.693a4.5 4.5 0 01-6.364-6.364l10.94-10.94A3 3 0 1119.5 7.372L8.552 18.32m.009-.01l-.01.01m5.699-9.941l-7.81 7.81a1.5 1.5 0 002.112 2.13" />
                </svg>
            </button>
            {/* Only where there is no mouse: on a desktop this would just open the file chooser again. */}
            <button type="button" onClick={() => cameraInput.current?.click()} disabled={disabled} className={`${button} hidden [@media(pointer:coarse)]:block`} title="Take a picture" aria-label="Take a picture">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-6 h-6">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0z" />
                </svg>
            </button>
        </>
    );
}

/** Small previews of the pictures waiting to be sent, each with a remove button. */
export function AttachedPreviews({ pictures }: { pictures: Attachments }) {
    if (pictures.attached.length === 0 && !pictures.uploading && !pictures.error) return null;
    return (
        <div className="mb-2 flex flex-wrap items-center gap-2">
            {pictures.attached.map(address => (
                <div key={address} className="relative">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={address} alt="Picture to send" className="h-16 w-16 object-cover rounded border border-gray-600" />
                    <button
                        type="button"
                        onClick={() => pictures.remove(address)}
                        aria-label="Remove this picture"
                        className="absolute -top-2 -right-2 h-6 w-6 rounded-full bg-gray-900 border border-gray-600 text-gray-200 hover:text-white text-xs leading-none"
                    >
                        ✕
                    </button>
                </div>
            ))}
            {pictures.uploading && <div className="h-16 w-16 rounded border border-gray-600 flex items-center justify-center"><div className="animate-spin h-5 w-5 border-2 border-blue-300 border-t-transparent rounded-full" /></div>}
            {pictures.error && <span role="alert" className="text-sm text-red-300">{pictures.error}</span>}
        </div>
    );
}

/** A sent picture inside a message: a thumbnail that opens large when clicked or tapped. */
export function SentPicture({ src, description }: { src: string; description: string }) {
    const [open, setOpen] = useState(false);

    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open]);


    // The address comes out of message text, so it is rebuilt from the one shape a sent
    // picture can have; anything else is not shown.
    const name = /^\/api\/avatars\/(sent_[A-Za-z0-9._-]+)$/.exec(src)?.[1];
    if (!name) return null;
    const address = `/api/avatars/${encodeURIComponent(name)}`;
    return (
        <span className="my-2 block">
            <button type="button" onClick={() => setOpen(true)} className="block cursor-zoom-in" aria-label="Show this picture large">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={address} alt={description || 'Sent picture'} className="max-h-64 max-w-full rounded shadow-lg" />
            </button>
            {open && createPortal(
                <div
                    role="dialog"
                    aria-modal="true"
                    aria-label="Large view. Click or tap anywhere to close."
                    onClick={() => setOpen(false)}
                    className="fixed inset-0 z-[200] bg-black/90 flex flex-col items-center justify-center gap-3 p-3 cursor-zoom-out"
                >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={address} alt="" className="max-w-full min-h-0 flex-1 object-contain rounded" />
                    {/* What the character was told the picture shows: it never sees the picture itself. */}
                    <p className="max-w-2xl max-h-[25vh] overflow-y-auto text-sm text-gray-300 whitespace-normal">
                        {description ? <><span className="text-gray-500">Seen as: </span>{description}</> : 'This picture could not be viewed, so the character does not know what it shows.'}
                    </p>
                </div>,
                document.body,
            )}
        </span>
    );
}
