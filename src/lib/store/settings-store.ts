import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { DEFAULT_REPLY_CHARS, DEFAULT_REPLY_TOKENS, raiseOldReplyLimits } from '@/lib/reply-limits';

interface LLMSettings {
    temperature: number;
    top_p: number;
    top_k: number;
    min_p: number;
    num_predict: number;
    trimLength: number;
    defaultShortTemperature: number;
    defaultLongTemperature: number;
    /** Call mode: seconds of silence before what you said is sent. */
    callSilenceSeconds: number;
    /** Let characters look things up on the internet (only when the server has search switched on). */
    webSearch: boolean;
}

interface SettingsState extends LLMSettings {
    updateSettings: (settings: Partial<LLMSettings>) => void;
    resetSettings: () => void;
}

const DEFAULT_SETTINGS: LLMSettings = {
    temperature: 1.12,
    top_p: 0.9,
    top_k: 40,
    min_p: 0.05,
    num_predict: DEFAULT_REPLY_TOKENS,
    trimLength: DEFAULT_REPLY_CHARS,
    defaultShortTemperature: 0.7,
    defaultLongTemperature: 1.12,
    callSilenceSeconds: 5,
    webSearch: true,
};

export const useSettingsStore = create<SettingsState>()(
    persist(
        (set) => ({
            ...DEFAULT_SETTINGS,
            updateSettings: (newSettings) => set((state) => ({ ...state, ...newSettings })),
            resetSettings: () => set(DEFAULT_SETTINGS),
        }),
        {
            name: 'mellowcake-settings',
            // Version 1 raised the reply limits; settings saved before it move up with them.
            version: 1,
            migrate: (stored, version) => (version < 1 && stored && typeof stored === 'object'
                ? raiseOldReplyLimits(stored as Record<string, unknown>)
                : stored) as SettingsState,
        }
    )
);
