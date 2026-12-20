import { NextResponse } from 'next/server';
import { noteChatActivity } from '@/services/chat-pipeline';

/**
 * Sent regularly by the call screen while a voice call is open. It counts as chat activity, so
 * memory capture, the profile and the diary (which borrow the GPU) wait until the call has ended.
 */
export async function POST() {
    noteChatActivity();
    return NextResponse.json({ ok: true });
}
