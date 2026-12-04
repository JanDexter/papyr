import { describe, it, expect, beforeEach } from 'vitest';
import { useAppStore } from '../../store/useAppStore';

/**
 * #82: `useNativePdflatex` is persisted, and #60 removed the only control
 * that could change it. Settings saved while the toggle existed can hold
 * `false`, which routes a desktop compile to the in-browser engine that is
 * not bundled (#35) with no way back.
 */
describe('papyr-settings migration (#82)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  // zustand has always written `version: 0` for this store, since that is
  // its default when no version is configured; that is what real saved
  // settings contain.
  it('forces a persisted useNativePdflatex: false back to true', async () => {
    localStorage.setItem('papyr-settings', JSON.stringify({
      state: { useNativePdflatex: false },
      version: 0,
    }));
    await useAppStore.persist.rehydrate();
    expect(useAppStore.getState().useNativePdflatex).toBe(true);
  });

  it('keeps every other persisted field intact', async () => {
    localStorage.setItem('papyr-settings', JSON.stringify({
      state: {
        useNativePdflatex: false,
        aiMode: 'cloud',
        localEndpoint: 'http://example.test:1234',
        cloudProvider: 'anthropic',
        collabDisplayName: 'Ada',
        centerMode: 'pdf',
        editorWidth: 33,
        fileTreeWidth: 300,
        logsHeight: 120,
        previewZoom: 175,
        zoomMode: 'manual',
        editorMode: 'visual',
      },
      version: 0,
    }));
    await useAppStore.persist.rehydrate();
    const s = useAppStore.getState();
    expect(s).toMatchObject({
      useNativePdflatex: true,
      aiMode: 'cloud',
      localEndpoint: 'http://example.test:1234',
      cloudProvider: 'anthropic',
      collabDisplayName: 'Ada',
      centerMode: 'pdf',
      editorWidth: 33,
      fileTreeWidth: 300,
      logsHeight: 120,
      previewZoom: 175,
      zoomMode: 'manual',
      editorMode: 'visual',
    });
  });

  it('leaves settings already at the current version alone', async () => {
    localStorage.setItem('papyr-settings', JSON.stringify({
      state: { useNativePdflatex: false, editorWidth: 27 },
      version: 1,
    }));
    await useAppStore.persist.rehydrate();
    // Not something the UI can produce today; it shows migrate is keyed on
    // the version and is not a blanket override of the field.
    expect(useAppStore.getState().useNativePdflatex).toBe(false);
    expect(useAppStore.getState().editorWidth).toBe(27);
  });

  it('writes the current version back so the migration runs once', async () => {
    localStorage.setItem('papyr-settings', JSON.stringify({
      state: { useNativePdflatex: false },
      version: 0,
    }));
    await useAppStore.persist.rehydrate();
    useAppStore.getState().setEditorWidth(41);
    const saved = JSON.parse(localStorage.getItem('papyr-settings')!);
    expect(saved.version).toBe(1);
    expect(saved.state.useNativePdflatex).toBe(true);
  });
});
