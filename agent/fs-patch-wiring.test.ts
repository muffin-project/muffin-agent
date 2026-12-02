import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import { cmdUndo } from '../cli/undo.js';
import type { Principal } from '../core/policy/types.js';
import { UndoJournal } from '../core/undo/journal.js';
import { type LoopDeps, runTurn } from './loop.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';

/**
 * `apply_patch` attraversa il kernel come `fs.patch`, con l'undo dietro **per
 * ogni file** — il guasto che questo test rende rosso è il cablaggio, non il
 * parser: se `resolveEffectPaths` non arriva al ramo `draft` del loop, la patch
 * viene rifiutata come non fotografabile; se arriva ma fotografa solo il primo
 * percorso, `muffin undo` lascia gli altri file com'erano dopo la patch.
 */
class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly calls: ChatCall[] = [];
  private i = 0;
  constructor(private readonly script: ChatResult[]) {}
  async chat(call: ChatCall): Promise<ChatResult> {
    this.calls.push(call);
    return (
      this.script[this.i++] ?? {
        text: 'fine',
        toolCalls: [],
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        model: 't',
      }
    );
  }
}

const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };

describe('apply_patch raggiunge il kernel come fs.patch, con l’undo di tutti i file', () => {
  it('una patch su 4 file: un turno, 4 copie, e `muffin undo` rimette tutto', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-wiring-patch-'));
    runInit({ home, apiKey: 'sk-never-called' });
    const workspace = mkdtempSync(join(tmpdir(), 'muffin-wiring-patch-ws-'));
    writeFileSync(join(workspace, 'uno.txt'), 'a\nb\n');
    writeFileSync(join(workspace, 'due.txt'), 'x\ny\n');
    writeFileSync(join(workspace, 'tre.txt'), 'da buttare\n');

    const runtime = buildRuntime(home, workspace);
    expect(runtime.deps.tools.find((t) => t.spec.name === 'apply_patch')?.capability).toBe(
      'fs.patch',
    );

    const patch = [
      '*** Begin Patch',
      '*** Update File: uno.txt',
      ' a',
      '-b',
      '+B',
      '*** Update File: due.txt',
      '*** Move to: spostato.txt',
      '-x',
      '+X',
      ' y',
      '*** Delete File: tre.txt',
      '*** Add File: nuovo.txt',
      '+ciao',
      '*** End Patch',
    ].join('\n');
    const call: ChatResult = {
      text: null,
      toolCalls: [{ id: 'p1', name: 'apply_patch', args: { patch } }],
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 't',
    };
    const deps: LoopDeps = { ...runtime.deps, provider: new Scripted([call]) };
    const result = await runTurn(deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session: deps.sessions.open('w-patch-1'),
      text: 'sistema i file',
    });

    expect(readFileSync(join(workspace, 'uno.txt'), 'utf8')).toBe('a\nB\n');
    expect(readFileSync(join(workspace, 'spostato.txt'), 'utf8')).toBe('X\ny\n');
    expect(existsSync(join(workspace, 'tre.txt'))).toBe(false);
    expect(existsSync(join(workspace, 'nuovo.txt'))).toBe(true);

    const entry = new UndoJournal(join(home, 'undo')).read(result.turnId);
    const copied = (entry?.snapshots ?? []).map((s) => s.path.split('/').at(-1)).sort();
    expect(copied).toEqual(['due.txt', 'nuovo.txt', 'spostato.txt', 'tre.txt', 'uno.txt']);

    const out = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    let code: number;
    try {
      code = cmdUndo([result.turnId, '--yes'], home);
    } finally {
      process.stdout.write = out;
    }
    expect(code).toBe(0);
    expect(readFileSync(join(workspace, 'uno.txt'), 'utf8')).toBe('a\nb\n');
    expect(readFileSync(join(workspace, 'due.txt'), 'utf8')).toBe('x\ny\n');
    expect(readFileSync(join(workspace, 'tre.txt'), 'utf8')).toBe('da buttare\n');
    expect(existsSync(join(workspace, 'spostato.txt'))).toBe(false);
    expect(existsSync(join(workspace, 'nuovo.txt'))).toBe(false);
  });

  it('una patch che non si applica non crea nessuna copia che inganni e non cambia niente', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-wiring-patch2-'));
    runInit({ home, apiKey: 'sk-never-called' });
    const workspace = mkdtempSync(join(tmpdir(), 'muffin-wiring-patch2-ws-'));
    writeFileSync(join(workspace, 'uno.txt'), 'a\nb\n');
    const runtime = buildRuntime(home, workspace);
    const patch = [
      '*** Begin Patch',
      '*** Update File: uno.txt',
      ' a',
      '-b',
      '+B',
      '*** Update File: manca.txt',
      '-q',
      '+r',
      '*** End Patch',
    ].join('\n');
    const call: ChatResult = {
      text: null,
      toolCalls: [{ id: 'p2', name: 'apply_patch', args: { patch } }],
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 't',
    };
    const deps: LoopDeps = { ...runtime.deps, provider: new Scripted([call]) };
    await runTurn(deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session: deps.sessions.open('w-patch-2'),
      text: 'sistema',
    });
    expect(readFileSync(join(workspace, 'uno.txt'), 'utf8')).toBe('a\nb\n');
  });
});
