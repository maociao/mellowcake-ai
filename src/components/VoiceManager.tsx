'use client';

import { useState } from 'react';
import { Logger } from '@/lib/logger';
import { HelpTooltip } from '@/components/ui/HelpTooltip';
import { VoiceBankModal } from '@/components/VoiceBankModal';

export function VoiceManager({ characterId, currentVoice, currentText, currentSpeed, currentVoiceName, onChanged }: { characterId: number, currentVoice?: string, currentText?: string, currentSpeed?: number, currentVoiceName?: string, onChanged: () => void }) {
    const [uploading, setUploading] = useState(false);
    const [showVoiceBank, setShowVoiceBank] = useState(false);
    const [speed, setSpeed] = useState(currentSpeed || 1.0);

    const handleSaveSpeed = async () => {
        try {
            await fetch(`/api/characters/${characterId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ voiceSpeed: speed })
            });
            onChanged();
            alert('Voice speed saved!');
        } catch (e) {
            Logger.error('Failed to save speed:', e);
            alert('Failed to save speed');
        }
    };

    const handleSelectVoice = async (voiceId: number) => {
        try {
            await fetch(`/api/characters/${characterId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ voiceId })
            });
            onChanged();
        } catch (e) {
            Logger.error('Failed to assign voice:', e);
            alert('Failed to assign voice');
        }
    };

    const handleUnassign = async () => {
        if (!confirm('Unassign voice?')) return;
        try {
            await fetch(`/api/characters/${characterId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ voiceId: null })
            });
            onChanged();
        } catch (e) {
            Logger.error('Failed to unassign voice:', e);
            alert('Failed to unassign voice');
        }
    };

    return (
        <div className="space-y-4">
            <div className="bg-gray-700 p-4 rounded">
                <h4 className="font-bold mb-4">Voice Settings</h4>

                {currentVoice ? (
                    <div className="mb-6 p-4 bg-gray-800 rounded">
                        <h5 className="text-sm text-gray-400 mb-2">Assigned Voice</h5>
                        <div className="flex justify-between items-center mb-2">
                            <span className="text-white font-medium">{currentVoiceName || 'Unknown Voice'}</span>
                            <button onClick={handleUnassign} className="text-xs text-red-400 hover:text-red-300">Unassign</button>
                        </div>
                        <audio controls src={`/voices/${currentVoice.split('/').pop()}`} className="w-full mb-2" />
                        {/* We detect path logic here: if it's full path or relative. 
                            The API returns logic already does fallback, but for audio src here we derived.
                            Ideally API should return a web-accessible URL.
                            Let's assume currentVoice is the API-derived path or we construct: 
                            If it's linked voice, it's just filename.
                        */}
                    </div>
                ) : (
                    <div className="mb-6 p-4 bg-gray-800 rounded text-center text-gray-500 text-sm">
                        No voice assigned. Use the Voice Bank to select one.
                    </div>
                )}

                <div className="mb-6 p-4 bg-gray-800 rounded">
                    <label className="block text-sm font-medium text-gray-400 mb-2 flex items-center gap-2">
                        Voice Speed: {speed.toFixed(1)}x
                        <HelpTooltip text="Adjust the speaking rate of the generated voice. 1.0 is normal speed." side="top" />
                    </label>
                    <input
                        type="range"
                        min="0.5"
                        max="2.0"
                        step="0.1"
                        value={speed}
                        onChange={e => setSpeed(parseFloat(e.target.value))}
                        className="w-full"
                    />
                    <div className="flex justify-between text-xs text-gray-500 mt-1">
                        <span>0.5x (Slower)</span>
                        <span>1.0x (Normal)</span>
                        <span>2.0x (Faster)</span>
                    </div>
                    <button onClick={handleSaveSpeed} className="mt-2 bg-blue-600 hover:bg-blue-500 text-white px-3 py-1 rounded text-xs">
                        Save Speed
                    </button>
                </div>

                <button
                    onClick={() => setShowVoiceBank(true)}
                    className="bg-purple-600 hover:bg-purple-500 text-white px-4 py-2 rounded w-full"
                >
                    Open Voice Bank
                </button>
            </div>

            <VoiceBankModal
                isOpen={showVoiceBank}
                onClose={() => setShowVoiceBank(false)}
                onSelect={handleSelectVoice}
            />

            {currentVoice && (
                <div className="bg-gray-700 p-4 rounded">
                    <h4 className="font-bold mb-4">Test Voice</h4>
                    <div className="space-y-4">
                        <input
                            id="test-voice-input"
                            className="w-full bg-gray-800 rounded p-2 text-white text-sm"
                            placeholder="Type something to speak..."
                            defaultValue="Hello, I am ready to chat."
                        />
                        <button
                            onClick={async (e) => {
                                const btn = e.currentTarget;
                                const input = document.getElementById('test-voice-input') as HTMLInputElement;
                                const text = input.value;
                                if (!text) return;

                                btn.disabled = true;
                                btn.textContent = 'Generating...';

                                try {
                                    const res = await fetch('/api/tts', {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ text, characterId })
                                    });
                                    if (res.ok) {
                                        const blob = await res.blob();
                                        const url = URL.createObjectURL(blob);
                                        const audio = new Audio(url);
                                        audio.play();
                                    } else {
                                        alert('TTS Generation failed');
                                    }
                                } catch (err) {
                                    Logger.error('Error generating TTS:', err);
                                    alert('Error generating TTS');
                                } finally {
                                    btn.disabled = false;
                                    btn.textContent = 'Test Voice';
                                }
                            }}
                            className="bg-purple-600 hover:bg-purple-500 text-white px-4 py-2 rounded w-full"
                        >
                            Test Voice
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
