/** Prompts for the full-body picture and the idle loops made from it. */

export function lookPrompt(outfit: string, scene: string, appearance = '', pose = ''): string {
    const wear = outfit.trim()
        ? `The outfit: ${outfit.trim()}.`
        : 'Keep the clothing style from the picture, extended naturally to the whole body.';
    const place = scene.trim() || 'a softly lit room with a plain blurred background';
    const stance = pose.trim() || 'standing upright and facing the camera, relaxed, with arms at the sides';
    // The avatar is often a small close-up, so the written description backs it up for hair and build.
    const looks = appearance.trim() ? `The person: ${appearance.trim().replace(/\s+/g, ' ').slice(0, 400).replace(/\.+$/, '')}. ` : '';
    return (
        `Show this same person in a full-body picture, head to toe. The pose: ${stance}. ` +
        'Keep the face, facial expression, hair colour, hairstyle, eye colour and skin tone exactly as in the ' +
        'picture, and keep the same visual style. Do not add glasses, jewellery or other accessories that are ' +
        `not in the picture or the outfit. ${looks}${wear} Soft even lighting. The place: ${place}. ` +
        'The whole body including the feet is visible in the frame.'
    );
}

/** Each ends back in the starting pose, because the clip's first and last frame are the same picture. */
export const IDLE_MOTIONS = [
    'breathes gently, shifts weight slightly from one foot to the other, blinks, tilts the head a little and gives a faint smile',
    'breathes calmly, glances to one side and back, blinks, and lets the shoulders rise and fall softly',
    'breathes gently, brushes a strand of hair back with one hand, smiles softly, and lowers the hand again',
    'breathes slowly, looks down for a moment then back up at the camera with a warm look, swaying very slightly',
    'breathes gently, shifts the hips a little, raises the eyebrows briefly in a friendly way and relaxes again',
];

/** `action` is the user's own description of the movement; without it a preset is used in turn. */
export function idlePrompt(motionIndex: number, action = ''): string {
    if (action.trim()) {
        return (
            `The person stays in the same spot. The action: ${action.trim().slice(0, 300)}. ` +
            'At the end they settle back into the exact starting pose. Natural smooth movement, static camera, fixed shot.'
        );
    }
    const motion = IDLE_MOTIONS[motionIndex % IDLE_MOTIONS.length];
    return (
        `The person stands in place, idle. They ${motion}, then settle back into the original pose. ` +
        'Subtle natural movement, feet stay in place, static camera, fixed shot.'
    );
}
