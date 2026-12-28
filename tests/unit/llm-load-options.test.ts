import { describe, expect, it } from 'vitest';
import { buildOptions, loadOptions } from '@/services/llm-service';

describe('Ollama load options', () => {
    it('loads without memory-mapping unless switched on', () => {
        expect(loadOptions(8192)).toEqual({ num_ctx: 8192, use_mmap: false });
    });

    it('are identical on the warm-up and on chat requests, so the model is not reloaded', () => {
        const chat = buildOptions({ num_ctx: 8192, temperature: 1 } as Parameters<typeof buildOptions>[0]);
        expect({ num_ctx: chat.num_ctx, use_mmap: chat.use_mmap }).toEqual(loadOptions(8192));
    });
});
